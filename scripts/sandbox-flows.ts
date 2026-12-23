// pnpm sandbox:flows [--only F01,F02] — runs the flows in eval/sandbox-flows.json against the real PayPal SANDBOX.
// The app is SettleAI's own services in this process, on a fresh in-memory database per flow: no web server, never the
// hosted site. The AI steps use the offline stub, because this measures payments. A sandbox buyer approves each order
// in PayPal's checkout page. Afterwards PayPal's own records are read back and compared with the ledger.
//
// Needs in .env.local: PAYPAL_ENV=sandbox, PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID,
// SANDBOX_WORKER_EMAIL, SANDBOX_BUYER_EMAIL, SANDBOX_BUYER_PASSWORD.
// Every attempt is appended to results/sandbox-flows/<run>.jsonl, failures included. PayPal ids are shortened.
import "./_env";
import { execSync } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { eq } from "drizzle-orm";
import plan from "../eval/sandbox-flows.json";
import { PayPalAdapter } from "@/core/adapters/paypal/live";
import { createStubLlm } from "@/core/agents/stub-fixtures";
import { makeSamplePhoto, offsetPoint } from "@/core/checks/sample-photos";
import { loadConfig } from "@/core/config";
import { createContainer, type Container } from "@/core/container";
import type { JobSpec } from "@/core/contracts";
import { openTestDb } from "@/core/db/client";
import { disputes, fundingOrders, ledgerEntries, ledgerTxns, milestones, payouts, refunds, releases, users } from "@/core/db/schema";
import { seed } from "@/core/db/seed";
import type { ClockPort } from "@/core/ports/clock";
import { fromPayPalValue } from "@/core/ports/payments";
import { escrowCode } from "@/core/services/ledger";
import { BuyerSession } from "./_buyer-session";
import { assertSandboxEnv, assertSandboxUrl, sandboxFetch, shortId } from "./_sandbox";

const RETURN_BASE = "https://settleai.invalid";
const SHOP = { lat: 22.7533, lng: 75.8937 };
const PAYER = "usr_ravi";
const WORKER = "usr_asha";
const ADMIN = "usr_meera";
const PAYOUTS_PATH = "/v1/payments/payouts";
type Plan = { id: string; type: string; rule: string; amounts?: number[]; double?: boolean };
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Real time plus an offset, so a challenge window or a one-minute wait does not have to be sat through. */
class OffsetClock implements ClockPort {
  private offset = 0;
  now = () => new Date(Date.now() + this.offset);
  advance(ms: number) {
    this.offset += ms;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const value = (m: { value: string } | undefined) => (m ? fromPayPalValue(m.value) : 0);

class Flow {
  checks: { rule: string; ok: boolean; detail: string }[] = [];
  notes: string[] = [];
  jobId = "";
  m1 = "";
  m2 = "";
  orderId = "";
  /** Payout batches made outside the app (direct flows). */
  constructor(
    readonly p: Plan,
    readonly c: Container,
    readonly clock: OffsetClock,
    readonly net: ReturnType<typeof sandboxFetch>,
    readonly pp: PayPalAdapter,
    readonly buyer: BuyerSession,
  ) {}
  get db() {
    return this.c.dbHandle.db;
  }
  check(rule: string, ok: boolean, detail: unknown = "") {
    this.checks.push({ rule, ok, detail: String(detail) });
  }

  /** Read-only PayPal lookup through the same guarded fetch. */
  async get(path: string): Promise<Any> {
    return (this.pp as Any).call("GET", path);
  }

  spec(): JobSpec {
    const now = this.clock.now().getTime();
    const [a, b] = this.p.amounts!;
    const criteria: JobSpec["milestones"][number]["acceptanceCriteria"] = [
      { id: "c1", text: "Photo of the cartons", evidenceType: "photo", check: "ai_visual" },
      { id: "c2", text: "GPS within 150 m", evidenceType: "geo", check: "deterministic", params: { maxDistanceM: 150 } },
    ];
    return {
      title: `Sandbox flow ${this.p.id}`,
      category: "delivery",
      summary: "Deliver 20 cartons to the shop.",
      currency: "USD",
      totalAmountMinor: a + b,
      location: { ...SHOP, radiusM: 150, label: "Vijay Nagar, Indore" },
      milestones: [
        { seq: 1, title: "Pickup", description: "Collect the cartons.", amountMinor: a, dueAt: new Date(now + 6 * 3600_000).toISOString(), acceptanceCriteria: criteria },
        { seq: 2, title: "Drop-off", description: "Deliver the cartons.", amountMinor: b, dueAt: new Date(now + 9 * 3600_000).toISOString(), acceptanceCriteria: criteria },
      ],
      clarifyingQuestions: [],
      riskNotes: [],
      confidence: 0.9,
    };
  }

  async order(approve = true) {
    const job = await this.c.jobs.createFromSpec({ payerId: PAYER, spec: this.spec(), createdBy: `user:${PAYER}` });
    this.jobId = job.id;
    const order = await this.c.funding.start({ jobId: job.id, payerId: PAYER, baseUrl: RETURN_BASE });
    this.orderId = order.orderId;
    if (approve) await this.buyer.approve(order.approveUrl!);
  }
  capture = () => this.c.funding.capture({ jobId: this.jobId, payerId: PAYER, orderId: this.orderId });

  /** Funding is confirmed by asking PayPal: its webhooks go to the hosted site, not to this process. */
  async accept() {
    await this.c.reconciliation.repairInFlight();
    const status = (await this.c.jobs.getRow(this.jobId))!.status;
    if (status !== "FUNDED") throw new Error(`Job is ${status} after the capture, not FUNDED`);
    await this.c.jobs.accept({ jobId: this.jobId, workerId: WORKER });
    const d = (await this.c.jobs.detail(this.jobId))!;
    [this.m1, this.m2] = d.milestones.map((m) => m.id);
    this.clock.advance(5 * 60_000);
  }
  async funded() {
    await this.order();
    await this.capture();
    await this.accept();
  }
  async submit(milestoneId: string, at = SHOP) {
    const bytes = await makeSamplePhoto({ seed: `${this.p.id}-${milestoneId}`, caption: "20 cartons", takenAt: new Date(this.clock.now().getTime() - 60_000), location: at });
    await this.c.proofs.addPhoto({ milestoneId, workerId: WORKER, bytes, declaredMime: "image/jpeg", source: "demo_sample" });
    await this.c.proofs.submit({ milestoneId, workerId: WORKER });
    return (await this.c.verification.run(milestoneId))?.decision;
  }
  async verified() {
    await this.funded();
    const decision = await this.submit(this.m1);
    if (decision !== "AUTO_RELEASE") throw new Error(`Proof was not approved: ${decision}`);
  }
  /** The state a revoked agent mandate leaves behind (set directly; the revocation path has its own tests). */
  async pause(milestoneId = this.m1) {
    await this.db.update(releases).set({ status: "CANCELLED" }).where(eq(releases.milestoneId, milestoneId));
    await this.db.update(milestones).set({ status: "PAUSED_MANDATE" }).where(eq(milestones.id, milestoneId));
  }
  async windowOver() {
    this.clock.advance(10 * 60_000);
    await this.c.releases.processDueWindows();
  }
  cancel = (id = this.m1) => this.c.releases.cancelPaused({ milestoneId: id, payerId: PAYER });
  resume = () => this.c.releases.resumePaused({ milestoneId: this.m1, payerId: PAYER });
  async proposed() {
    await this.verified();
    const d = await this.c.disputes.open({ milestoneId: this.m1, userId: PAYER, reason: "Some cartons arrived crushed" });
    await this.c.disputes.addEvidence({ disputeId: d.id, userId: PAYER, text: "6 of 20 cartons arrived crushed and the tea inside was spilled" });
    await this.c.disputes.proposeNow({ disputeId: d.id, userId: PAYER });
    return d.id;
  }
  respond = (disputeId: string, userId: string, accept = true) => this.c.disputes.respond({ disputeId, userId, accept });
  async msStatus(id = this.m1) {
    return (await this.db.select().from(milestones).where(eq(milestones.id, id)))[0].status;
  }
  /** What the app's background timers do, repeated until no payout is in flight (at most `rounds` x 5 s). */
  async settle(rounds = 24) {
    for (let i = 0; i < rounds; i++) {
      await this.c.releases.processDueWindows();
      await this.c.outbox.runDue();
      await this.c.reconciliation.repairInFlight();
      const open = (await this.db.select().from(payouts)).filter((p) => ["CREATED", "PROCESSING", "PENDING"].includes(p.status));
      if (!open.length) return;
      await sleep(5000);
    }
  }
}

const settledCount = (r: PromiseSettledResult<unknown>[]) => `${r.filter((x) => x.status === "fulfilled").length} of ${r.length} requests succeeded`;

interface Expect {
  captures: number;
  refunds: number;
  payouts: number;
  /** Ledger minus PayPal, when the rule says it must differ. */
  ledgerAhead?: (f: Flow, truth: Truth) => number;
}
const RUN: Record<string, (f: Flow) => Promise<Expect | null>> = {
  async payout(f) {
    await f.verified();
    await f.windowOver();
    await f.settle();
    f.check("milestone RELEASED", (await f.msStatus()) === "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 1 };
  },
  async payout_two_milestones(f) {
    await f.verified();
    await f.windowOver();
    await f.settle();
    f.clock.advance(5 * 60_000);
    f.check("second proof approved", (await f.submit(f.m2)) === "AUTO_RELEASE");
    await f.windowOver();
    await f.settle();
    const status = (await f.c.jobs.getRow(f.jobId))!.status;
    f.check("job COMPLETED", status === "COMPLETED", status);
    f.check("escrow empty", (await f.c.ledger.balance(escrowCode(f.jobId))) === 0, await f.c.ledger.balance(escrowCode(f.jobId)));
    return { captures: 1, refunds: 0, payouts: 2 };
  },
  async dispute_split(f) {
    const id = await f.proposed();
    await f.respond(id, PAYER);
    await f.respond(id, WORKER);
    await f.settle();
    const [d] = await f.db.select().from(disputes);
    f.check("dispute EXECUTED", d.status === "EXECUTED", d.status);
    return { captures: 1, refunds: 1, payouts: 1 };
  },
  async dispute_full_refund(f) {
    const id = await f.proposed();
    await f.respond(id, WORKER, false);
    await f.c.disputes.adminResolve({ disputeId: id, adminId: ADMIN, releaseToWorkerMinor: 0, faultClass: "WORKER_NONPERFORMANCE", note: "Nothing usable was delivered" });
    const [d] = await f.db.select().from(disputes);
    f.check("dispute EXECUTED", d.status === "EXECUTED", d.status);
    return { captures: 1, refunds: 1, payouts: 0 };
  },
  async cancel_refund(f) {
    await f.verified();
    await f.pause();
    await f.cancel();
    f.check("milestone CANCELLED", (await f.msStatus()) === "CANCELLED", await f.msStatus());
    return { captures: 1, refunds: 1, payouts: 0 };
  },
  async two_refunds_one_capture(f) {
    await f.verified();
    await f.pause();
    await f.pause(f.m2);
    await f.cancel(f.m1);
    await f.cancel(f.m2);
    f.check("both CANCELLED", (await f.msStatus(f.m1)) === "CANCELLED" && (await f.msStatus(f.m2)) === "CANCELLED");
    return { captures: 1, refunds: 2, payouts: 0 };
  },
  async double_capture(f) {
    await f.order();
    const r = await Promise.allSettled([f.capture(), f.capture()]);
    f.notes.push(settledCount(r));
    f.check("at least one request succeeded", r.some((x) => x.status === "fulfilled"));
    await f.accept();
    const funding = (await f.db.select().from(ledgerTxns)).filter((t) => t.kind === "funding");
    f.check("one funding entry", funding.length === 1, funding.length);
    return { captures: 1, refunds: 0, payouts: 0 };
  },
  async double_payout_payer(f) {
    await f.verified();
    await f.pause();
    f.notes.push(settledCount(await Promise.allSettled([f.resume(), f.resume()])));
    await f.settle();
    f.check("milestone RELEASED", (await f.msStatus()) === "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 1 };
  },
  async double_payout_admin(f) {
    await f.funded();
    const decision = await f.submit(f.m1, offsetPoint(SHOP, 5000));
    f.check("proof from the wrong place held", decision === "HOLD" || decision === "HUMAN_REVIEW", decision);
    const approve = () => f.c.releases.approve({ milestoneId: f.m1, adminId: ADMIN, note: "Checked by phone" });
    f.notes.push(settledCount(await Promise.allSettled([approve(), approve()])));
    await f.settle();
    f.check("milestone RELEASED", (await f.msStatus()) === "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 1 };
  },
  async double_payout_timer(f) {
    await f.verified();
    const [rel] = await f.db.select().from(releases).where(eq(releases.milestoneId, f.m1));
    f.clock.advance(10 * 60_000);
    const pay = () => f.c.treasury.executeRelease(rel.id, "sandbox-flows");
    f.notes.push(settledCount(await Promise.allSettled([f.c.releases.processDueWindows(), pay(), pay()])));
    await f.settle();
    return { captures: 1, refunds: 0, payouts: 1 };
  },
  async double_refund_cancel(f) {
    await f.verified();
    await f.pause();
    f.notes.push(settledCount(await Promise.allSettled([f.cancel(), f.cancel()])));
    f.check("milestone CANCELLED", (await f.msStatus()) === "CANCELLED", await f.msStatus());
    return { captures: 1, refunds: 1, payouts: 0 };
  },
  async cancel_and_pay_at_once(f) {
    await f.verified();
    await f.pause();
    const r = await Promise.allSettled([f.cancel(), f.resume()]);
    f.notes.push(settledCount(r));
    await f.settle();
    const paid = (await f.msStatus()) === "RELEASED";
    f.notes.push(paid ? "the payout won" : "the refund won");
    f.check("exactly one request won", r.filter((x) => x.status === "fulfilled").length === 1);
    return { captures: 1, refunds: paid ? 0 : 1, payouts: paid ? 1 : 0 };
  },
  async double_dispute_accept(f) {
    const id = await f.proposed();
    await f.respond(id, WORKER);
    f.notes.push(settledCount(await Promise.allSettled([f.respond(id, PAYER), f.respond(id, PAYER)])));
    await f.settle();
    const [d] = await f.db.select().from(disputes);
    f.check("dispute EXECUTED", d.status === "EXECUTED", d.status);
    return { captures: 1, refunds: 1, payouts: 1 };
  },
  async direct_double_refund(f) {
    await f.funded();
    const [fund] = await f.db.select().from(fundingOrders);
    const send = () => f.pp.refundCapture({ requestId: `ref_direct:${fund.id}`, captureId: fund.paypalCaptureId!, amountMinor: 200, currency: "USD", invoiceId: fund.id, noteToPayer: "Sandbox duplicate test" });
    const r = await Promise.allSettled([send(), send()]);
    f.notes.push(settledCount(r), ...outcomes(r));
    const t = await truth(f);
    f.check("PayPal shows 1 refund of 200", t.refunds.length === 1 && t.refunds[0].amount === 200, `${t.refunds.length} refund(s)`);
    return null;
  },
  async direct_double_payout(f) {
    const id = `dup_${f.p.id}_${Date.now()}`;
    const send = () => f.pp.createPayout({ requestId: `rel_${id}`, senderBatchId: id, senderItemId: id, receiverEmail: process.env.SANDBOX_WORKER_EMAIL!, amountMinor: 100, currency: "USD", note: "SettleAI sandbox duplicate test" });
    let r: PromiseSettledResult<unknown>[];
    if (f.p.id === "F20") r = await Promise.allSettled([send(), send()]);
    else {
      const first = await Promise.allSettled([send()]);
      await sleep(5000);
      r = [...first, ...(await Promise.allSettled([send()]))];
    }
    f.notes.push(settledCount(r), ...outcomes(r));
    await sleep(15_000);
    const t = await truth(f);
    f.check("PayPal shows 1 batch with 1 item", t.batches === 1 && t.payouts.length === 1, `${t.batches} batch(es), ${t.payouts.length} item(s) ${t.payouts.map((p) => p.status).join(",")}`);
    return null;
  },
  async refund_answer_lost(f) {
    await f.verified();
    await f.pause();
    f.net.state.dropAnswer = (m, p) => m === "POST" && p.endsWith("/refund");
    const first = await Promise.allSettled([f.cancel()]);
    f.net.state.dropAnswer = undefined;
    f.check("the first request failed for the app", first[0].status === "rejected");
    f.clock.advance(61_000);
    const report = await f.c.reconciliation.run();
    f.check("reported as refund_unconfirmed", report.mismatches.some((m) => m.kind === "refund_unconfirmed"), report.mismatches.map((m) => m.kind).join(","));
    const r = await Promise.allSettled(f.p.double ? [f.cancel(), f.cancel()] : [f.cancel()]);
    f.notes.push(`repeat: ${settledCount(r)}`, ...outcomes(r));
    f.check("milestone CANCELLED", (await f.msStatus()) === "CANCELLED", await f.msStatus());
    return { captures: 1, refunds: 1, payouts: 0 };
  },
  async payout_answer_lost(f) {
    await f.verified();
    f.net.state.dropAnswer = (m, p) => m === "POST" && p === PAYOUTS_PATH;
    await f.windowOver();
    f.net.state.dropAnswer = undefined;
    f.clock.advance(61_000);
    const report = await f.c.reconciliation.run();
    f.check("reported as payout_unconfirmed", report.mismatches.some((m) => m.kind === "payout_unconfirmed"), report.mismatches.map((m) => m.kind).join(",") || "nothing reported");
    await sleep(10_000);
    await f.settle();
    f.check("milestone RELEASED", (await f.msStatus()) === "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 1 };
  },
  async capture_answer_lost(f) {
    await f.order();
    f.net.state.dropAnswer = (m, p) => m === "POST" && p.endsWith("/capture");
    const first = await Promise.allSettled([f.capture()]);
    f.net.state.dropAnswer = undefined;
    f.check("the first request failed for the app", first[0].status === "rejected");
    const again = await Promise.allSettled([f.capture()]);
    f.notes.push(...outcomes(again));
    f.check("trying again succeeded", again[0].status === "fulfilled");
    await f.accept();
    return { captures: 1, refunds: 0, payouts: 0 };
  },
  async payout_unclaimed(f) {
    await f.db.update(users).set({ paypalEmail: `settleai-nobody-${Date.now()}@example.com` }).where(eq(users.id, WORKER));
    await f.verified();
    await f.windowOver();
    for (let i = 0; i < 12; i++) {
      await f.c.reconciliation.repairInFlight();
      if ((await f.db.select().from(payouts))[0]?.status === "UNCLAIMED") break;
      await sleep(5000);
    }
    const [po] = await f.db.select().from(payouts);
    f.check("payout UNCLAIMED", po.status === "UNCLAIMED", po.status);
    f.check("milestone not RELEASED", (await f.msStatus()) !== "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 0, ledgerAhead: (_, t) => t.payouts.filter((p) => p.status === "UNCLAIMED").reduce((a, p) => a + p.amount + p.fee, 0) };
  },
  async payout_refused(f) {
    await f.db.update(users).set({ paypalEmail: "not-an-email" }).where(eq(users.id, WORKER));
    await f.verified();
    await f.windowOver();
    const [rel] = await f.db.select().from(releases).where(eq(releases.milestoneId, f.m1));
    const [po] = await f.db.select().from(payouts);
    f.notes.push(`PayPal said: ${po?.failureReason?.replace(/ \(debug_id.*\)/, "")}`);
    f.check("release PAYOUT_FAILED", rel.status === "PAYOUT_FAILED", rel.status);
    f.check("milestone not RELEASED", (await f.msStatus()) !== "RELEASED", await f.msStatus());
    return { captures: 1, refunds: 0, payouts: 0 };
  },
  async capture_not_approved(f) {
    await f.order(false);
    const r = await Promise.allSettled([f.capture()]);
    f.notes.push(...outcomes(r));
    f.check("PayPal refused the capture", r[0].status === "rejected" && /ORDER_NOT_APPROVED/.test(String(r[0].reason)));
    const status = (await f.c.jobs.getRow(f.jobId))!.status;
    f.check("job not FUNDED", status === "AWAITING_FUNDING", status);
    return { captures: 0, refunds: 0, payouts: 0 };
  },
  async forged_webhook(f) {
    await f.order(false);
    const body = { id: `WH-FORGED-${Date.now()}`, event_type: "PAYMENT.CAPTURE.COMPLETED", event_version: "1.0", resource_type: "capture", create_time: new Date().toISOString(), resource: { id: "8XX00000XX000000X", status: "COMPLETED", amount: { currency_code: "USD", value: "8.77" }, supplementary_data: { related_ids: { order_id: f.orderId } } } };
    const headers = {
      "paypal-auth-algo": "SHA256withRSA",
      "paypal-cert-url": "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-1d93a270",
      "paypal-transmission-id": "00000000-0000-11f0-0000-000000000000",
      "paypal-transmission-sig": Buffer.from("forged signature").toString("base64"),
      "paypal-transmission-time": new Date().toISOString(),
    };
    const outcome = await f.c.webhooks.process(headers, JSON.stringify(body));
    const asked = f.net.calls.find((c) => c.path.endsWith("/verify-webhook-signature"));
    f.check("PayPal was asked and said FAILURE", (asked?.body as Any)?.verification_status === "FAILURE", (asked?.body as Any)?.verification_status ?? `HTTP ${asked?.status}`);
    f.check("event rejected", outcome === "rejected", outcome);
    const status = (await f.c.jobs.getRow(f.jobId))!.status;
    f.check("job not FUNDED", status === "AWAITING_FUNDING", status);
    return { captures: 0, refunds: 0, payouts: 0 };
  },
};

const outcomes = (r: PromiseSettledResult<unknown>[]) => r.map((x, i) => `request ${i + 1}: ${x.status === "fulfilled" ? "ok" : String((x.reason as Error).message).replace(/ \(debug_id.*\)/, "")}`);

interface Truth {
  captures: { id: string; status: string; amount: number; fee: number }[];
  refunds: { id: string; status: string; amount: number; feeBack: number }[];
  payouts: { item: string; status: string; amount: number; fee: number }[];
  batches: number;
  /** What should be left of this flow's money in the platform's PayPal balance. */
  net: number;
}

/** PayPal's own records of this flow, read back after it ended. */
async function truth(f: Flow): Promise<Truth> {
  const captures: Truth["captures"] = [];
  const refundsSeen: Truth["refunds"] = [];
  if (f.orderId) {
    const payments = (await f.get(`/v2/checkout/orders/${f.orderId}`)).purchase_units?.[0]?.payments ?? {};
    for (const c of payments.captures ?? []) {
      const full = await f.get(`/v2/payments/captures/${c.id}`);
      captures.push({ id: c.id, status: full.status, amount: value(full.amount), fee: value(full.seller_receivable_breakdown?.paypal_fee) });
    }
    for (const r of payments.refunds ?? []) {
      const full = await f.get(`/v2/payments/refunds/${r.id}`);
      refundsSeen.push({ id: r.id, status: full.status, amount: value(full.amount), feeBack: value(full.seller_payable_breakdown?.paypal_fee) });
    }
  }
  // Every payout this process ever asked for went through the recorder, so the list of batches is complete.
  const batchIds = new Set(f.net.calls.filter((c) => c.method === "POST" && c.path === PAYOUTS_PATH && c.status < 300).map((c) => String((c.body as Any).batch_header.payout_batch_id)));
  const items: Truth["payouts"] = [];
  for (const id of batchIds) {
    let batch = await f.get(`${PAYOUTS_PATH}/${id}`);
    for (let i = 0; i < 12 && !(batch.items?.length && batch.items.every((x: Any) => !["PENDING", undefined].includes(x.transaction_status))); i++) {
      await sleep(5000);
      batch = await f.get(`${PAYOUTS_PATH}/${id}`);
    }
    for (const x of batch.items ?? []) items.push({ item: x.payout_item_id, status: x.transaction_status, amount: value(x.payout_item?.amount), fee: value(x.payout_item_fee) });
  }
  const out = items.filter((x) => ["SUCCESS", "UNCLAIMED", "PENDING", "ONHOLD"].includes(x.status));
  const net =
    captures.filter((c) => ["COMPLETED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(c.status)).reduce((a, c) => a + c.amount - c.fee, 0) -
    refundsSeen.filter((r) => r.status === "COMPLETED").reduce((a, r) => a + r.amount - r.feeBack, 0) -
    out.reduce((a, x) => a + x.amount + x.fee, 0);
  return { captures, refunds: refundsSeen, payouts: items, batches: batchIds.size, net };
}

async function commonChecks(f: Flow, e: Expect) {
  const t = await truth(f);
  const paid = t.payouts.filter((p) => p.status === "SUCCESS");
  f.check(`PayPal shows ${e.captures} capture(s)`, t.captures.length === e.captures, t.captures.length);
  f.check(`PayPal shows ${e.refunds} refund(s)`, t.refunds.length === e.refunds && t.refunds.every((r) => r.status === "COMPLETED"), t.refunds.map((r) => r.status).join(",") || 0);
  f.check(`PayPal shows ${e.payouts} successful payout(s)`, paid.length === e.payouts, t.payouts.map((p) => p.status).join(",") || 0);
  const sum = (rows: { amountMinor: number }[]) => rows.reduce((a, r) => a + r.amountMinor, 0);
  const appRefunds = sum((await f.db.select().from(refunds)).filter((r) => r.status === "COMPLETED"));
  const appPayouts = sum((await f.db.select().from(payouts)).filter((r) => r.status === "SUCCEEDED"));
  f.check("refund amounts agree", appRefunds === t.refunds.reduce((a, r) => a + r.amount, 0), `app ${appRefunds}`);
  f.check("payout amounts agree", appPayouts === paid.reduce((a, p) => a + p.amount, 0), `app ${appPayouts}`);
  const ledger = await f.c.ledger.balance("PAYPAL_BALANCE");
  const ahead = e.ledgerAhead?.(f, t) ?? 0;
  f.check(ahead ? `ledger is ahead of PayPal by the unclaimed ${ahead}` : "ledger equals PayPal's figures", ledger - t.net === ahead, `ledger ${ledger}, PayPal ${t.net}`);
  const problems = await f.c.ledger.checkInvariants();
  f.check("ledger invariants hold", problems.length === 0, problems.join("; "));
  f.clock.advance(61_000);
  const report = await f.c.reconciliation.run();
  f.check("reconciliation reports no mismatch", report.ok, report.mismatches.map((m) => m.kind).join(","));
}

async function ledgerLines(f: Flow) {
  const rows = await f.db.select().from(ledgerTxns);
  const entries = await f.db.select().from(ledgerEntries);
  return rows.map((t) => ({ entry: t.idempotencyKey.replace(/:([a-z]+_)?(\w+)$/, (_, p, id) => `:${p ?? ""}...${id.slice(-4)}`), amountMinor: entries.filter((x) => x.txnId === t.id).reduce((a, x) => a + x.debitMinor, 0) }));
}

async function main() {
  // The gate: nothing below runs unless this is provably the sandbox.
  assertSandboxEnv(process.env);
  const env = process.env;
  const missing = ["PAYPAL_WEBHOOK_ID", "SANDBOX_WORKER_EMAIL", "SANDBOX_BUYER_EMAIL", "SANDBOX_BUYER_PASSWORD"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Add to .env.local: ${missing.join(", ")}`);
  const gate = sandboxFetch();
  const adapter = (net: ReturnType<typeof sandboxFetch>) => new PayPalAdapter({ clientId: env.PAYPAL_CLIENT_ID!, clientSecret: env.PAYPAL_CLIENT_SECRET!, env: "sandbox", webhookId: env.PAYPAL_WEBHOOK_ID, fetchImpl: net.fetch, timeoutMs: 45_000 });
  const base = (adapter(gate) as Any).base as string;
  assertSandboxUrl(base);
  await (adapter(gate) as Any).accessToken(); // live credentials do not work on this host
  console.log(`Target ${new URL(base).host}, PAYPAL_ENV=${env.PAYPAL_ENV}, sandbox credentials accepted. Database: in memory, one per flow.\n`);

  const only = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1].split(",") : null;
  const flows = (plan.flows as Plan[]).filter((p) => !only || only.includes(p.id));
  const runId = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
  mkdirSync("results/sandbox-flows", { recursive: true });
  const file = `results/sandbox-flows/${runId}.jsonl`;
  const cfg = loadConfig({ APP_MODE: "LIVE", LLM_PROVIDER: "stub", PAYPAL_ENV: "sandbox", PAYPAL_CLIENT_ID: env.PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET: env.PAYPAL_CLIENT_SECRET, PAYPAL_WEBHOOK_ID: env.PAYPAL_WEBHOOK_ID, CHALLENGE_WINDOW_SECONDS: "60", STORAGE_LOCAL_DIR: ".data/sandbox-flows" });
  const buyer = new BuyerSession(RETURN_BASE, env.SANDBOX_BUYER_EMAIL!, env.SANDBOX_BUYER_PASSWORD!);
  const commit = execSync("git rev-parse --short HEAD").toString().trim();
  let passed = 0;

  for (const p of flows) {
    const started = Date.now();
    const net = sandboxFetch();
    const pp = adapter(net);
    const clock = new OffsetClock();
    const dbHandle = await openTestDb();
    await seed(dbHandle.db);
    const c = await createContainer(cfg, { dbHandle, clock, payments: pp, llm: createStubLlm() });
    const f = new Flow(p, c, clock, net, pp, buyer);
    let error: string | undefined;
    try {
      const e = await RUN[p.type](f);
      if (e) await commonChecks(f, e);
    } catch (err) {
      error = String((err as Error).message).replace(/ \(debug_id.*\)/, "").slice(0, 300);
    }
    const pass = !error && f.checks.length > 0 && f.checks.every((x) => x.ok);
    if (pass) passed++;
    const t = await truth(f).catch(() => null);
    const row = {
      run: runId,
      commit,
      flow: p.id,
      type: p.type,
      double: Boolean(p.double),
      result: pass ? "PASS" : "FAIL",
      error,
      seconds: Math.round((Date.now() - started) / 1000),
      paypal: t && {
        order: shortId(f.orderId),
        captures: t.captures.map((x) => ({ id: shortId(x.id), status: x.status, amountMinor: x.amount, feeMinor: x.fee })),
        refunds: t.refunds.map((x) => ({ id: shortId(x.id), status: x.status, amountMinor: x.amount, feeBackMinor: x.feeBack })),
        payouts: t.payouts.map((x) => ({ id: shortId(x.item), status: x.status, amountMinor: x.amount, feeMinor: x.fee })),
        netMinor: t.net,
      },
      ledger: await ledgerLines(f),
      ledgerPaypalBalanceMinor: await c.ledger.balance("PAYPAL_BALANCE"),
      moneyOutCalls: net.calls.filter((x) => x.method === "POST" && (x.path === PAYOUTS_PATH || x.path.endsWith("/refund") || x.path.endsWith("/capture"))).map((x) => ({ call: x.path.split("/").at(-1), status: x.status, answerDropped: x.answerDropped })),
      checks: f.checks,
      notes: f.notes,
    };
    appendFileSync(file, `${JSON.stringify(row)}\n`);
    console.log(`${row.result} ${p.id} ${p.type} (${row.seconds} s)${error ? ` ERROR ${error}` : ""}`);
    for (const x of f.checks.filter((x) => !x.ok)) console.log(`     failed: ${x.rule} [${x.detail}]`);
    for (const n of f.notes) console.log(`     ${n}`);
    await dbHandle.close().catch(() => {});
  }
  await buyer.close();
  console.log(`\n${passed}/${flows.length} flows passed. Log: ${file}`);
  process.exit(passed === flows.length ? 0 : 1);
}

main().catch((err) => {
  console.error((err as Error).message ?? err);
  process.exit(1);
});
