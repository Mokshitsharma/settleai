// TreasuryService: the ONLY code path that calls PayPal money-out endpoints (Payouts, Refunds).
// Deterministic, never driven directly by an LLM. Claim-then-call pattern makes every payout idempotent.
import { and, asc, count, desc, eq, gte, inArray, isNull, like, lte, or, sum } from "drizzle-orm";
import type { Db } from "@/core/db/client";
import { fundingOrders, jobs, mandates, milestones, payouts, refunds, releases, users } from "@/core/db/schema";
import type { GuardDecision, PaymentMandatePayload } from "@/core/contracts";
import type { EventHub } from "@/core/events/hub";
import { newId } from "@/core/ids";
import { formatMinor, splitProportional } from "@/core/money";
import type { ClockPort } from "@/core/ports/clock";
import { TERMINAL_PAYOUT_FAILURES, type CreatePayoutInput, type PaymentsPort, type PayoutItemStatus, type RefundResult } from "@/core/ports/payments";
import { assertTransition, canTransition } from "@/core/state/machines";
import type { AttestationService } from "./attestations";
import { CircuitOpenError } from "@/core/reliability/circuit-breaker";
import type { AuditService } from "./audit";
import { escrowCode, type LedgerService } from "./ledger";
import type { OutboxService } from "./outbox";
import type { PolicyService } from "./policy";
import type { ReputationService } from "./reputation";

export class TreasuryError extends Error {
  constructor(
    readonly code:
      | "NOT_FOUND"
      | "KILL_SWITCH"
      | "NO_PAYOUT_EMAIL"
      | "INVALID_STATE"
      | "GUARD_DENIED"
      | "INSUFFICIENT_ESCROW"
      | "NOT_FUNDED"
      | "REFUND_FAILED",
    message: string,
    readonly decision?: GuardDecision,
  ) {
    super(message);
  }
}

/** Mandate Guard gate G3, injected so Treasury cannot be called without it once wired (T207). */
export type ReleaseGuard = (args: { releaseId: string; jobId: string; amountMinor: number }) => Promise<GuardDecision>;

/** How long a claimed PayPal call may still be running. Longer than the adapter's timeouts (token + call, 15 s each). */
export const IN_FLIGHT_MS = 60_000;
/**
 * PayPal documents its duplicate protection for Payments v2 request ids as 6 hours in one place and 45 days in another
 * (docs/paypal-notes.md). After the shorter one, repeating a refund could pay twice, so it is left to a person.
 */
const REFUND_RETRY_LIMIT_MS = 5 * 3600_000;
/** PayPal refuses a sender_batch_id it has seen in the last 30 days, so repeating a payout is safe for longer. */
const PAYOUT_RETRY_LIMIT_MS = 24 * 3600_000;

/** PayPal answered and said no (4xx). Anything else, such as a timeout or a 5xx, may still have moved the money. */
const refusedByPayPal = (err: unknown) => (err as { retryable?: boolean } | null)?.retryable === false;

export class TreasuryService {
  constructor(
    private readonly db: Db,
    private readonly payments: PaymentsPort,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly attestations: AttestationService,
    private readonly events: EventHub,
    private readonly clock: ClockPort,
    private readonly opts: { killSwitch: boolean; releaseGuard?: ReleaseGuard; outbox?: OutboxService },
    private readonly reputation: ReputationService,
    private readonly policy: PolicyService,
  ) {}

  /** Platform fee share for one milestone: the job fee split proportionally to milestone amounts. */
  async feeShare(jobId: string, milestoneSeq: number): Promise<number> {
    const [job] = await this.db.select().from(jobs).where(eq(jobs.id, jobId));
    const ms = await this.db.select().from(milestones).where(eq(milestones.jobId, jobId)).orderBy(asc(milestones.seq));
    if (job.feeMinor === 0 || ms.every((m) => m.amountMinor === 0)) return 0;
    const shares = splitProportional(job.feeMinor, ms.map((m) => Math.max(m.amountMinor, 0)));
    return shares[ms.findIndex((m) => m.seq === milestoneSeq)] ?? 0;
  }

  /** The part of a milestone's fee that is never refunded: its share of the PayPal costs in the signed Payment Mandate. */
  async nonRefundableFeeShare(jobId: string, milestoneSeq: number): Promise<number> {
    const [pm] = await this.db.select().from(mandates).where(and(eq(mandates.type, "payment"), eq(mandates.subjectId, jobId))).orderBy(desc(mandates.createdAt)).limit(1);
    const processing = (pm?.payloadJson as PaymentMandatePayload | undefined)?.funding.processingFeeMinor ?? 0;
    if (processing === 0) return 0;
    const ms = await this.db.select().from(milestones).where(eq(milestones.jobId, jobId)).orderBy(asc(milestones.seq));
    const shares = splitProportional(processing, ms.map((m) => Math.max(m.amountMinor, 0)));
    return shares[ms.findIndex((m) => m.seq === milestoneSeq)] ?? 0;
  }

  retainFee(args: { jobId: string; refType: string; refId: string; feeMinor: number }) {
    return this.ledger.recordFeeRetained(args);
  }

  /**
   * Executes an approved release via PayPal Payouts. Safe to call repeatedly: the first call claims the
   * release (PAYOUT_PENDING + a unique payouts row); later calls return the existing payout.
   */
  async executeRelease(releaseId: string, actor: string): Promise<{ status: string; payoutId: string }> {
    if (this.opts.killSwitch) throw new TreasuryError("KILL_SWITCH", "All payouts are paused by the kill switch");

    // Phase 1: claim inside a transaction.
    const claim = await this.db.transaction(async (tx) => {
      const [rel] = await tx.select().from(releases).where(eq(releases.id, releaseId)).for("update");
      if (!rel) throw new TreasuryError("NOT_FOUND", "Release not found");
      if (rel.status === "PAYOUT_PENDING" || rel.status === "PAYOUT_SUCCEEDED") {
        const [existing] = await tx.select().from(payouts).where(eq(payouts.releaseId, rel.id)).orderBy(asc(payouts.createdAt));
        return { kind: "existing" as const, status: rel.status, payoutId: existing?.id ?? "" };
      }
      if (!canTransition("RELEASE", rel.status, "PAYOUT_PENDING")) {
        throw new TreasuryError("INVALID_STATE", `Release is ${rel.status}`);
      }
      const [ms] = await tx.select().from(milestones).where(eq(milestones.id, rel.milestoneId));
      const [job] = await tx.select().from(jobs).where(eq(jobs.id, ms.jobId));
      const [worker] = job.workerId ? await tx.select().from(users).where(eq(users.id, job.workerId)) : [];
      if (!worker?.paypalEmail) throw new TreasuryError("NO_PAYOUT_EMAIL", "Worker has no PayPal email on file");

      const escrow = await this.ledger.balance(escrowCode(job.id), tx);
      if (escrow < rel.amountMinor + rel.feeMinor) throw new TreasuryError("INSUFFICIENT_ESCROW", "Escrow does not cover this release");

      const [{ n }] = await tx.select({ n: count() }).from(payouts).where(eq(payouts.releaseId, rel.id));
      const senderItemId = n === 0 ? rel.id : `${rel.id}-r${n}`; // retries need a fresh PayPal id
      const payoutId = newId("po");
      await tx.insert(payouts).values({
        id: payoutId,
        releaseId: rel.id,
        senderItemId,
        amountMinor: rel.amountMinor,
        status: "CREATED",
      });
      await tx.update(releases).set({ status: "PAYOUT_PENDING", payoutId, updatedAt: this.clock.now() }).where(eq(releases.id, rel.id));
      return { kind: "claimed" as const, rel, ms, job, worker, payoutId, senderItemId };
    });
    if (claim.kind === "existing") return { status: claim.status, payoutId: claim.payoutId };
    const { rel, ms, job, worker, payoutId, senderItemId } = claim;

    // Gate G3 runs immediately before the PayPal call (spec §7.4). Wired to Mandate Guard in T207.
    if (this.opts.releaseGuard) {
      const decision = await this.opts.releaseGuard({ releaseId: rel.id, jobId: job.id, amountMinor: rel.amountMinor });
      if (decision.result !== "allow") {
        await this.markPayoutFailed(payoutId, rel.id, `GUARD_${decision.reasonCodes.join("+")}`, true);
        throw new TreasuryError("GUARD_DENIED", decision.message, decision);
      }
    }

    this.events.publish(`job:${job.id}`, "payout.submitted", `Payout of ${formatMinor(rel.amountMinor)} submitted to PayPal`);
    // Stored before the call, so a repeat sends exactly the same request even if the worker's email changes in between.
    const request = {
      requestId: `rel_${senderItemId}`,
      senderBatchId: senderItemId,
      senderItemId,
      receiverEmail: worker.paypalEmail!,
      amountMinor: rel.amountMinor,
      currency: "USD" as const,
      note: `SettleAI: ${job.title}, milestone ${ms.seq} (${ms.title})`,
    };
    await this.db.update(payouts).set({ rawJson: { request } }).where(eq(payouts.id, payoutId));
    let result;
    try {
      result = await this.payments.createPayout(request);
    } catch (err) {
      if (!(err instanceof CircuitOpenError) && !refusedByPayPal(err)) {
        // PayPal may have paid. The payout stays CREATED and the release PAYOUT_PENDING, so a late webhook still applies,
        // reconciliation reports it, and nothing can start a second payout with a fresh id.
        const error = (err as Error).message.slice(0, 200);
        await this.db.transaction(async (tx) => {
          await tx.update(payouts).set({ failureReason: error, updatedAt: this.clock.now() }).where(and(eq(payouts.id, payoutId), eq(payouts.status, "CREATED")));
          await this.opts.outbox?.deadLetterNow(tx, { topic: "payout.ambiguous", dedupeKey: `poa:${payoutId}`, payload: { releaseId: rel.id, payoutId }, error });
        });
        this.events.publish(`job:${job.id}`, "payout.unconfirmed", `PayPal has not confirmed the payout of ${formatMinor(rel.amountMinor)} yet. SettleAI will check; it cannot be paid twice.`);
        throw err;
      }
      // CircuitOpenError: PayPal never saw the request, so an automatic retry (fresh sender_item_id) cannot
      // double-pay. A refusal (4xx) moved no money, but trying again unchanged would fail again: a person looks at it.
      const outbox = this.opts.outbox;
      await this.markPayoutFailed(payoutId, rel.id, (err as Error).message.slice(0, 200), false, async (tx) => {
        if (!outbox) return;
        if (err instanceof CircuitOpenError) {
          await outbox.enqueue(tx, { topic: "payout.retry", dedupeKey: `por:${rel.id}`, payload: { releaseId: rel.id } });
        } else {
          await outbox.deadLetterNow(tx, { topic: "payout.ambiguous", dedupeKey: `poa:${payoutId}`, payload: { releaseId: rel.id, payoutId }, error: (err as Error).message.slice(0, 200) });
        }
      });
      throw err;
    }
    await this.db
      .update(payouts)
      .set({ paypalBatchId: result.batchId, paypalItemId: result.itemId ?? null, rawJson: result.raw as object, status: "PROCESSING", updatedAt: this.clock.now() })
      .where(eq(payouts.id, payoutId));
    await this.applyPayoutStatus({ payoutId, status: result.status, itemId: result.itemId, failureReason: result.failureReason, paypalFeeMinor: result.paypalFeeMinor }, actor);
    const [fresh] = await this.db.select().from(releases).where(eq(releases.id, rel.id));
    return { status: fresh.status, payoutId };
  }

  /**
   * Finishes payouts whose answer from PayPal was lost, by sending the same request again. PayPal keeps one batch per
   * sender_batch_id: it either makes the payout it never got or points at the one it already made. Returns how many.
   */
  async confirmUnansweredPayouts(): Promise<string[]> {
    if (this.opts.killSwitch) return [];
    const now = this.clock.now().getTime();
    const unanswered = and(eq(payouts.status, "CREATED"), isNull(payouts.paypalBatchId), lte(payouts.updatedAt, new Date(now - IN_FLIGHT_MS)), gte(payouts.createdAt, new Date(now - PAYOUT_RETRY_LIMIT_MS)));
    const confirmed: string[] = [];
    for (const po of await this.db.select().from(payouts).where(unanswered)) {
      const request = (po.rawJson as { request?: CreatePayoutInput } | null)?.request;
      if (!request) continue; // left to a person, reported by reconciliation
      const [claimed] = await this.db.update(payouts).set({ updatedAt: this.clock.now() }).where(and(eq(payouts.id, po.id), unanswered)).returning();
      if (!claimed) continue;
      // PayPal may never have got the first request, so a mandate revoked since then must still stop it.
      const [rel] = await this.db.select({ jobId: milestones.jobId }).from(releases).innerJoin(milestones, eq(milestones.id, releases.milestoneId)).where(eq(releases.id, po.releaseId));
      const decision = await this.opts.releaseGuard?.({ releaseId: po.releaseId, jobId: rel.jobId, amountMinor: po.amountMinor });
      if (decision && decision.result !== "allow") {
        await this.db.update(payouts).set({ rawJson: { notRepeated: decision.reasonCodes } }).where(and(eq(payouts.id, po.id), eq(payouts.status, "CREATED")));
        continue;
      }
      try {
        const result = await this.payments.createPayout(request);
        await this.db
          .update(payouts)
          .set({ paypalBatchId: result.batchId, paypalItemId: result.itemId ?? null, failureReason: null, status: "PROCESSING", updatedAt: this.clock.now() })
          .where(and(eq(payouts.id, po.id), eq(payouts.status, "CREATED")));
        await this.applyPayoutStatus({ payoutId: po.id, status: result.status, itemId: result.itemId, failureReason: result.failureReason, paypalFeeMinor: result.paypalFeeMinor }, "system:reconciliation");
        confirmed.push(po.id);
      } catch (err) {
        if (refusedByPayPal(err)) await this.markPayoutFailed(po.id, po.releaseId, (err as Error).message.slice(0, 200), false);
        else console.error("payout still unconfirmed", po.id, (err as Error).message);
      }
    }
    return confirmed;
  }

  private async markPayoutFailed(
    payoutId: string,
    releaseId: string,
    reason: string,
    cancelRelease: boolean,
    followUp?: (tx: Parameters<Parameters<Db["transaction"]>[0]>[0]) => Promise<void>,
  ) {
    await this.db.transaction(async (tx) => {
      await tx.update(payouts).set({ status: "FAILED", failureReason: reason, updatedAt: this.clock.now() }).where(eq(payouts.id, payoutId));
      await tx
        .update(releases)
        .set({ status: cancelRelease ? "CANCELLED" : "PAYOUT_FAILED", updatedAt: this.clock.now() })
        .where(eq(releases.id, releaseId));
      await followUp?.(tx);
    });
  }

  /**
   * Applies a payout item status from the API response, a webhook or polling. State-machine safe:
   * stale or repeated updates are ignored. On SUCCEEDED: ledger, milestone RELEASED, attestation.
   */
  async applyPayoutStatus(
    args: { payoutId?: string; senderItemId?: string; itemId?: string; status: PayoutItemStatus; failureReason?: string; paypalFeeMinor?: number },
    actor = "system",
  ): Promise<"applied" | "ignored"> {
    const outcome = await this.db.transaction(async (tx) => {
      const where = args.payoutId
        ? eq(payouts.id, args.payoutId)
        : args.senderItemId
          ? eq(payouts.senderItemId, args.senderItemId)
          : eq(payouts.paypalItemId, args.itemId ?? "");
      const [po] = await tx.select().from(payouts).where(where).for("update");
      if (!po) return { applied: false as const };
      if (po.status === args.status || (po.status !== "CREATED" && !canTransition("PAYOUT", po.status, args.status))) {
        return { applied: false as const };
      }
      await tx
        .update(payouts)
        .set({ status: args.status, paypalItemId: po.paypalItemId ?? args.itemId ?? null, failureReason: args.failureReason ?? null, updatedAt: this.clock.now() })
        .where(eq(payouts.id, po.id));
      await this.opts.outbox?.resolveDeadLetter(tx, `poa:${po.id}`);
      const [rel] = await tx.select().from(releases).where(eq(releases.id, po.releaseId)).for("update");
      const [ms] = await tx.select().from(milestones).where(eq(milestones.id, rel.milestoneId)).for("update");

      if (args.status === "SUCCEEDED" && rel.status === "PAYOUT_PENDING") {
        assertTransition("RELEASE", rel.status, "PAYOUT_SUCCEEDED");
        await tx.update(releases).set({ status: "PAYOUT_SUCCEEDED", updatedAt: this.clock.now() }).where(eq(releases.id, rel.id));
        const posted = await this.ledger.recordRelease({ jobId: ms.jobId, releaseId: rel.id, payoutMinor: rel.amountMinor, feeMinor: rel.feeMinor }, tx);
        if (args.paypalFeeMinor !== undefined) await this.ledger.recordPayPalFee({ refType: "payout", refId: po.id, feeMinor: args.paypalFeeMinor }, tx);
        // A repeated success (late webhook, reconciliation) must not count the same release twice.
        const releasedMinor = posted.duplicate ? ms.releasedMinor : ms.releasedMinor + rel.amountMinor;
        const fullyReleased = releasedMinor >= ms.amountMinor;
        await tx
          .update(milestones)
          .set({
            releasedMinor,
            status: fullyReleased && canTransition("MILESTONE", ms.status, "RELEASED") ? "RELEASED" : ms.status,
            updatedAt: this.clock.now(),
          })
          .where(eq(milestones.id, ms.id));
        await this.audit.append(
          { actor, action: "release.paid", entityType: "release", entityId: rel.id, payload: { payoutId: po.id, amountMinor: rel.amountMinor, itemId: args.itemId ?? po.paypalItemId } },
          tx,
        );
        await this.attestations.append(
          {
            jobId: ms.jobId,
            type: "settlement",
            subjectId: rel.id,
            payload: {
              milestoneSeq: ms.seq,
              amountMinor: rel.amountMinor,
              feeMinor: rel.feeMinor,
              payoutItemId: args.itemId ?? po.paypalItemId,
              payoutStatus: "SUCCEEDED",
              decisionSource: rel.decisionSource,
            },
          },
          tx,
        );
        if (fullyReleased) await this.activateNextMilestone(tx, ms.jobId, ms.seq);
        const [job] = await tx.select().from(jobs).where(eq(jobs.id, ms.jobId));
        let trust: number | null = null;
        // Disputed payouts carry their own trust effects (DisputeService); no success bonus for them.
        if (job.workerId && rel.decisionSource !== "dispute") {
          const policy = await this.policy.active(tx);
          trust = await this.reputation.apply(tx, { userId: job.workerId, delta: policy.trustDeltas.release_success, reason: "release_success", refType: "release", refId: rel.id });
        }
        await this.maybeCompleteJob(tx, ms.jobId);
        return {
          applied: true as const,
          jobId: ms.jobId,
          message: `PayPal payout succeeded: ${formatMinor(rel.amountMinor)} to the worker${trust !== null ? `; trust score now ${trust}` : ""}`,
          type: "payout.succeeded",
        };
      }
      if (TERMINAL_PAYOUT_FAILURES.includes(args.status) && rel.status === "PAYOUT_PENDING") {
        await tx.update(releases).set({ status: "PAYOUT_FAILED", updatedAt: this.clock.now() }).where(eq(releases.id, rel.id));
        await this.audit.append(
          { actor, action: "release.payout_failed", entityType: "release", entityId: rel.id, payload: { status: args.status, reason: args.failureReason ?? null } },
          tx,
        );
        return { applied: true as const, jobId: ms.jobId, message: `PayPal payout ${args.status}; funds stay held for this job`, type: "payout.failed" };
      }
      return { applied: true as const, jobId: ms.jobId, message: `Payout status ${args.status}`, type: "payout.status" };
    });
    if (!outcome.applied) return "ignored";
    this.events.publish(`job:${outcome.jobId}`, outcome.type, outcome.message);
    return "applied";
  }

  private async activateNextMilestone(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], jobId: string, afterSeq: number) {
    const ms = await tx.select().from(milestones).where(eq(milestones.jobId, jobId)).orderBy(asc(milestones.seq));
    const next = ms.find((m) => m.seq > afterSeq && m.status === "PENDING");
    if (next) await tx.update(milestones).set({ status: "ACTIVE", activatedAt: this.clock.now(), updatedAt: this.clock.now() }).where(eq(milestones.id, next.id));
  }

  private async maybeCompleteJob(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], jobId: string) {
    const ms = await tx.select().from(milestones).where(eq(milestones.jobId, jobId));
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId));
    if (ms.every((m) => m.status === "RELEASED" || m.status === "RESOLVED") && canTransition("JOB", job.status, "COMPLETED")) {
      await tx.update(jobs).set({ status: "COMPLETED", updatedAt: this.clock.now() }).where(eq(jobs.id, jobId));
    }
  }

  /**
   * Refund part of the escrow to the payer via Payments v2 capture refund. Never more than escrow.
   *
   * `key` names what the refund is for ("dispute:<id>", "milestone_cancel:<id>"). It makes the PayPal request id, so
   * the same refund asked for twice is one refund, while separate partial refunds need separate keys. Claim-then-call:
   * a call that fails or times out leaves the row CREATED, reported by reconciliation and never repeated on its own.
   * A person repeating the action sends the same request id again, which PayPal answers with the first result.
   */
  async refund(args: { jobId: string; key: string; amountMinor: number; reason: string; actor: string; disputeId?: string }): Promise<{ refundId: string; status: string }> {
    // Phase 1: claim inside a transaction. The job row lock makes refunds of one job take turns.
    const claim = await this.db.transaction(async (tx) => {
      await tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, args.jobId)).for("update");
      const [funding] = await tx
        .select()
        .from(fundingOrders)
        .where(and(eq(fundingOrders.jobId, args.jobId), eq(fundingOrders.status, "CONFIRMED")));
      if (!funding?.paypalCaptureId) throw new TreasuryError("NOT_FUNDED", "Job has no confirmed capture to refund");

      const base = `ref_${args.key}`;
      const attempts = await tx.select().from(refunds).where(and(eq(refunds.jobId, args.jobId), or(eq(refunds.requestId, base), like(refunds.requestId, `${base}-r%`))));
      const current = attempts.find((r) => r.status !== "FAILED" && r.status !== "CANCELLED");
      const now = this.clock.now();
      if (current) {
        if (current.amountMinor !== args.amountMinor) throw new TreasuryError("INVALID_STATE", `This refund was already requested for ${formatMinor(current.amountMinor)}`);
        if (current.status !== "CREATED") return { kind: "existing" as const, refundId: current.id, status: current.status };
        if (now.getTime() - current.updatedAt.getTime() < IN_FLIGHT_MS) throw new TreasuryError("INVALID_STATE", "This refund is already being sent to PayPal. Try again in a minute.");
        if (now.getTime() - current.createdAt.getTime() > REFUND_RETRY_LIMIT_MS) {
          throw new TreasuryError("INVALID_STATE", "PayPal never confirmed this refund, and it is too old to repeat safely. A person has to check it in PayPal first.");
        }
        await tx.update(refunds).set({ updatedAt: now }).where(eq(refunds.id, current.id));
        return { kind: "claimed" as const, refundId: current.id, requestId: current.requestId, funding };
      }

      const escrow = await this.ledger.balance(escrowCode(args.jobId), tx);
      // Refunds PayPal has not confirmed yet are not in the ledger, but their money is spoken for.
      const [{ pending }] = await tx.select({ pending: sum(refunds.amountMinor) }).from(refunds).where(and(eq(refunds.jobId, args.jobId), inArray(refunds.status, ["CREATED", "PENDING"])));
      const available = escrow - Number(pending ?? 0);
      if (args.amountMinor <= 0 || args.amountMinor > available) {
        throw new TreasuryError("INSUFFICIENT_ESCROW", `Refund ${args.amountMinor} exceeds escrow ${available}`);
      }
      const refundId = newId("rfd");
      const requestId = attempts.length === 0 ? base : `${base}-r${attempts.length}`; // PayPal refused the earlier one: retries need a fresh id
      await tx.insert(refunds).values({ id: refundId, jobId: args.jobId, disputeId: args.disputeId ?? null, requestId, amountMinor: args.amountMinor, status: "CREATED" });
      return { kind: "claimed" as const, refundId, requestId, funding };
    });
    if (claim.kind === "existing") return { refundId: claim.refundId, status: claim.status };
    const { refundId, requestId, funding } = claim;

    let result: RefundResult;
    try {
      result = await this.payments.refundCapture({
        requestId,
        captureId: funding.paypalCaptureId!,
        amountMinor: args.amountMinor,
        currency: "USD",
        invoiceId: funding.id,
        noteToPayer: args.reason,
      });
    } catch (err) {
      // It may have reached PayPal (timeout, 5xx): park it for reconciliation or a person, never retry it blindly.
      const error = (err as Error).message.slice(0, 200);
      await this.db.transaction(async (tx) => {
        await this.opts.outbox?.deadLetterNow(tx, { topic: "refund.ambiguous", dedupeKey: `rfa:${refundId}`, payload: { refundId, jobId: args.jobId, requestId }, error });
      });
      this.events.publish(`job:${args.jobId}`, "refund.unconfirmed", `PayPal has not confirmed the refund of ${formatMinor(args.amountMinor)}. It can be tried again in a minute without paying twice.`);
      throw err;
    }
    await this.recordRefundResult(refundId, result, args.actor);
    if (result.status === "FAILED" || result.status === "CANCELLED") throw new TreasuryError("REFUND_FAILED", `PayPal did not make the refund (${result.status}). The money is still held for this job; try again.`);
    return { refundId, status: result.status };
  }

  /** Stores PayPal's answer once, with the ledger entry when the money has moved. */
  private async recordRefundResult(refundId: string, result: RefundResult, actor: string): Promise<void> {
    const row = await this.db.transaction(async (tx) => {
      const [r] = await tx.select().from(refunds).where(eq(refunds.id, refundId)).for("update");
      if (r.status !== "CREATED") return null;
      await tx
        .update(refunds)
        .set({ paypalRefundId: result.refundId, status: result.status, rawJson: result.raw as object, updatedAt: this.clock.now() })
        .where(eq(refunds.id, refundId));
      if (result.status === "COMPLETED") {
        await this.ledger.recordRefund({ jobId: r.jobId, refundId, amountMinor: r.amountMinor }, tx);
        if (result.paypalFeeReturnedMinor !== undefined) await this.ledger.recordPayPalFeeReturned({ refType: "refund", refId: refundId, feeMinor: result.paypalFeeReturnedMinor }, tx);
        await this.audit.append(
          { actor, action: "refund.completed", entityType: "job", entityId: r.jobId, payload: { refundId, amountMinor: r.amountMinor, paypalRefundId: result.refundId } },
          tx,
        );
      }
      await this.opts.outbox?.resolveDeadLetter(tx, `rfa:${refundId}`);
      return r;
    });
    if (row) this.events.publish(`job:${row.jobId}`, "refund." + result.status.toLowerCase(), `Refund of ${formatMinor(row.amountMinor)}: ${result.status}`);
  }

  /**
   * A person looked up an unconfirmed refund in PayPal. With PayPal's refund id it is booked as completed; without one
   * PayPal never made it, so it is closed and the action can be repeated with a fresh id. No PayPal call is made.
   */
  async resolveUnconfirmedRefund(args: { refundId: string; paypalRefundId?: string; actor: string }): Promise<void> {
    const [r] = await this.db.select().from(refunds).where(eq(refunds.id, args.refundId));
    if (!r) throw new TreasuryError("NOT_FOUND", "Refund not found");
    if (r.status !== "CREATED" || this.clock.now().getTime() - r.updatedAt.getTime() < IN_FLIGHT_MS) throw new TreasuryError("INVALID_STATE", `Refund is ${r.status === "CREATED" ? "still being sent" : r.status}`);
    if (args.paypalRefundId) {
      await this.recordRefundResult(r.id, { refundId: args.paypalRefundId, status: "COMPLETED", raw: { resolvedBy: args.actor } }, args.actor);
      return;
    }
    await this.db.transaction(async (tx) => {
      await tx.update(refunds).set({ status: "FAILED", rawJson: { resolvedBy: args.actor }, updatedAt: this.clock.now() }).where(and(eq(refunds.id, r.id), eq(refunds.status, "CREATED")));
      await this.audit.append({ actor: args.actor, action: "refund.not_made", entityType: "job", entityId: r.jobId, payload: { refundId: r.id, amountMinor: r.amountMinor } }, tx);
      await this.opts.outbox?.resolveDeadLetter(tx, `rfa:${r.id}`);
    });
  }
}
