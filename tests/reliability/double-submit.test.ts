// The same money action submitted twice at the same moment, and PayPal calls that fail half way: money must
// move once, and nothing may be left stuck or repeated blindly. Runs on the real database engine (PGlite).
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { PayPalApiError } from "@/core/adapters/paypal/live";
import { MockPayPalAdapter } from "@/core/adapters/paypal/mock";
import { deadLetters, disputes, milestones, payouts, refunds, releases, users } from "@/core/db/schema";
import { escrowCode } from "@/core/services/ledger";
import { fundedJob, verifiedMilestone, world, type World } from "../world";

const open: World[] = [];
afterEach(async () => {
  for (const w of open.splice(0)) await w.c.dbHandle.close().catch(() => {});
});

/** Mock PayPal that takes a moment to answer and records the request id of every money-out call. */
class SlowPayPal extends MockPayPalAdapter {
  payoutIds: string[] = [];
  refundIds: string[] = [];
  /** "before": PayPal never got it. "after": PayPal did it, but the answer was lost. */
  failRefund?: "before" | "after";
  failPayout?: "before" | "after";
  override async createPayout(input: Parameters<MockPayPalAdapter["createPayout"]>[0]) {
    this.payoutIds.push(input.requestId);
    await new Promise((r) => setTimeout(r, 25));
    if (this.failPayout === "before") throw new Error("ECONNRESET");
    const out = await super.createPayout(input);
    if (this.failPayout === "after") throw new Error("The operation was aborted due to timeout");
    return out;
  }
  override async refundCapture(input: Parameters<MockPayPalAdapter["refundCapture"]>[0]) {
    this.refundIds.push(input.requestId);
    await new Promise((r) => setTimeout(r, 25));
    if (this.failRefund === "before") throw new Error("ECONNRESET");
    const out = await super.refundCapture(input);
    if (this.failRefund === "after") throw new Error("The operation was aborted due to timeout");
    return out;
  }
}

async function mk() {
  const pp = new SlowPayPal();
  const w = await world({ payments: pp });
  open.push(w);
  return { ...w, pp, db: w.c.dbHandle.db };
}
type W = Awaited<ReturnType<typeof mk>>;

const msRow = async (w: W, id: string) => (await w.db.select().from(milestones).where(eq(milestones.id, id)))[0];
const escrow = (w: W, jobId: string) => w.c.ledger.balance(escrowCode(jobId));

/** Milestone 1 (40.00 + 0.80 fee share, 102.00 funded) stopped by a revoked mandate, waiting for the payer. */
async function paused(w: W) {
  const { jobId, m1 } = await verifiedMilestone(w);
  await w.db.update(releases).set({ status: "CANCELLED" }).where(eq(releases.milestoneId, m1));
  await w.db.update(milestones).set({ status: "PAUSED_MANDATE" }).where(eq(milestones.id, m1));
  return { jobId, m1 };
}

async function inReview(w: W) {
  const { jobId, m1 } = await verifiedMilestone(w);
  await w.db.update(releases).set({ status: "CANCELLED" }).where(eq(releases.milestoneId, m1));
  await w.db.update(milestones).set({ status: "NEEDS_REVIEW" }).where(eq(milestones.id, m1));
  return { jobId, m1 };
}

async function proposed(w: W) {
  const { jobId, m1 } = await verifiedMilestone(w);
  const d = await w.c.disputes.open({ milestoneId: m1, userId: "usr_ravi", reason: "Cartons damaged" });
  await w.c.disputes.addEvidence({ disputeId: d.id, userId: "usr_ravi", text: "6 of 20 cartons arrived crushed and the tea inside was spilled" });
  await w.c.disputes.proposeNow({ disputeId: d.id, userId: "usr_ravi" });
  return { jobId, m1, disputeId: d.id };
}

async function escalated(w: W) {
  const x = await proposed(w);
  await w.c.disputes.respond({ disputeId: x.disputeId, userId: "usr_ravi", accept: false });
  return x;
}

const decide = (w: W, disputeId: string, releaseToWorkerMinor = 2000) =>
  w.c.disputes.adminResolve({ disputeId, adminId: "usr_meera", releaseToWorkerMinor, faultClass: "SPEC_AMBIGUITY", note: "Split" });

describe("the same action submitted twice at once", () => {
  it("cancel after a pause: one refund", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const cancel = () => w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" });
    const results = await Promise.allSettled([cancel(), cancel()]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(w.pp.refundIds).toHaveLength(1);
    expect(await w.db.select().from(refunds)).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("CANCELLED");
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    expect((await w.c.attestations.chain(jobId)).filter((a) => a.payload.decision === "CANCELLED_BY_PAYER")).toHaveLength(1);
    await expect(cancel()).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("payer approval after a pause: one payout", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const resume = () => w.c.releases.resumePaused({ milestoneId: m1, payerId: "usr_ravi" });
    const results = await Promise.allSettled([resume(), resume()]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.payoutIds).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("RELEASED");
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
  });

  it("payer approval and cancel together: only one of them moves money", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const results = await Promise.allSettled([w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" }), w.c.releases.resumePaused({ milestoneId: m1, payerId: "usr_ravi" })]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.payoutIds.length + w.pp.refundIds.length).toBe(1);
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
  });

  it("two admins approve the same review: one payout; approve and reject together: one decision", async () => {
    const w = await mk();
    const a = await inReview(w);
    const approve = (m: string) => w.c.releases.approve({ milestoneId: m, adminId: "usr_meera", note: "ok" });
    const results = await Promise.allSettled([approve(a.m1), approve(a.m1)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.payoutIds).toHaveLength(1);
    expect(await escrow(w, a.jobId)).toBe(10200 - 4080);

    const b = await inReview(w);
    const both = await Promise.allSettled([approve(b.m1), w.c.releases.reject({ milestoneId: b.m1, adminId: "usr_meera", reason: "no" })]);
    expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("two admins settle the same dispute with different splits: one payout, one refund, one trust change", async () => {
    const w = await mk();
    const { jobId, m1, disputeId } = await escalated(w);
    const results = await Promise.allSettled([decide(w, disputeId, 2000), decide(w, disputeId, 3000)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.payoutIds).toHaveLength(1);
    expect(w.pp.refundIds).toHaveLength(1);
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    expect((await msRow(w, m1)).status).toBe("RESOLVED");
  });

  it("a party's acceptance sent twice settles the dispute once", async () => {
    const w = await mk();
    const { jobId, disputeId } = await proposed(w);
    await w.c.disputes.respond({ disputeId, userId: "usr_asha", accept: true });
    const [before] = await w.db.select().from(users).where(eq(users.id, "usr_asha"));
    const accept = () => w.c.disputes.respond({ disputeId, userId: "usr_ravi", accept: true });
    const results = await Promise.allSettled([accept(), accept()]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.payoutIds).toHaveLength(1);
    expect(w.pp.refundIds).toHaveLength(1);
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    const [after] = await w.db.select().from(users).where(eq(users.id, "usr_asha"));
    expect(after.trustScore).toBe(before.trustScore - 4);
  });

  it("the arbiter asked twice at once leaves one proposal", async () => {
    const w = await mk();
    const { m1 } = await verifiedMilestone(w);
    const d = await w.c.disputes.open({ milestoneId: m1, userId: "usr_ravi", reason: "Not happy" });
    const ask = () => w.c.disputes.proposeNow({ disputeId: d.id, userId: "usr_ravi" });
    await Promise.allSettled([ask(), ask()]);
    const { disputeProposals } = await import("@/core/db/schema");
    expect(await w.db.select().from(disputeProposals).where(eq(disputeProposals.disputeId, d.id))).toHaveLength(1);
  });
});

describe("refund ids", () => {
  const refund = (w: W, jobId: string, key: string, amountMinor: number) => w.c.treasury.refund({ jobId, key, amountMinor, reason: "test", actor: "admin:usr_meera" });

  it("separate partial refunds get different ids; the same one repeated returns the first refund", async () => {
    const w = await mk();
    const job = await fundedJob(w);
    const a = await refund(w, job.id, "goodwill:1", 1000);
    await refund(w, job.id, "goodwill:2", 1000);
    expect(new Set(w.pp.refundIds).size).toBe(2);
    expect(await refund(w, job.id, "goodwill:1", 1000)).toEqual(a);
    expect(w.pp.refundIds).toHaveLength(2);
    expect(await escrow(w, job.id)).toBe(8200);
    await expect(refund(w, job.id, "goodwill:1", 1500)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("two refunds at once cannot together take more than the escrow", async () => {
    const w = await mk();
    const job = await fundedJob(w);
    const results = await Promise.allSettled([refund(w, job.id, "a:1", 6000), refund(w, job.id, "a:2", 6000)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(w.pp.refundIds).toHaveLength(1);
  });

  it("a refund PayPal reports as FAILED is not booked, and trying again uses a fresh id", async () => {
    const w = await mk();
    const job = await fundedJob(w);
    const real = w.pp.refundCapture.bind(w.pp);
    w.pp.refundCapture = async (i) => {
      w.pp.refundIds.push(i.requestId);
      return { refundId: "REF-FAILED", status: "FAILED", raw: {} };
    };
    await expect(refund(w, job.id, "x:1", 1000)).rejects.toMatchObject({ code: "REFUND_FAILED" });
    expect(await escrow(w, job.id)).toBe(10200);
    w.pp.refundCapture = real;
    expect((await refund(w, job.id, "x:1", 1000)).status).toBe("COMPLETED");
    expect(new Set(w.pp.refundIds).size).toBe(2);
    expect(await escrow(w, job.id)).toBe(9200);
  });
});

describe("PayPal failures between the claim and the answer", () => {
  it("a refund that timed out is reported, never repeated on its own, and finishes once with the same id", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const cancel = () => w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" });
    w.pp.failRefund = "after"; // PayPal refunded, the answer was lost
    await expect(cancel()).rejects.toThrow(/timeout/);
    expect((await msRow(w, m1)).status).toBe("CANCELLING");
    const [row] = await w.db.select().from(refunds);
    expect(row.status).toBe("CREATED");
    expect(await escrow(w, jobId)).toBe(10200); // not booked until PayPal confirms it
    expect(await w.db.select().from(deadLetters)).toMatchObject([{ topic: "refund.ambiguous", resolvedAt: null }]);

    // Too soon: the first call could still be running.
    await expect(cancel()).rejects.toMatchObject({ code: "INVALID_STATE" });
    // The payer can no longer have the paused milestone paid out instead.
    await expect(w.c.releases.resumePaused({ milestoneId: m1, payerId: "usr_ravi" })).rejects.toMatchObject({ code: "INVALID_STATE" });

    w.clock.advance(61_000);
    w.pp.failRefund = undefined;
    await w.c.releases.processDueWindows();
    await w.c.outbox.runDue();
    const report = await w.c.reconciliation.run();
    expect(report.ok).toBe(false);
    expect(report.mismatches).toContainEqual(expect.objectContaining({ kind: "refund_unconfirmed", ref: row.id }));
    expect(report.mismatches).toContainEqual(expect.objectContaining({ kind: "cancellation_unfinished", ref: m1 }));
    expect(w.pp.refundIds).toHaveLength(1); // no blind retry

    await cancel();
    expect(w.pp.refundIds).toHaveLength(2);
    expect(new Set(w.pp.refundIds).size).toBe(1);
    expect(w.pp.drainOutbox().filter((e) => e.eventType === "PAYMENT.CAPTURE.REFUNDED")).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("CANCELLED");
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    expect((await w.db.select().from(deadLetters))[0].resolvedAt).not.toBeNull();
    expect((await w.c.reconciliation.run()).mismatches).toEqual([]);
  });

  it("two retries of a timed-out refund at once make one call", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const cancel = () => w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" });
    w.pp.failRefund = "before";
    await expect(cancel()).rejects.toThrow("ECONNRESET");
    w.pp.failRefund = undefined;
    w.clock.advance(61_000);
    await Promise.allSettled([cancel(), cancel()]);
    expect(w.pp.refundIds).toHaveLength(2); // the failed one and one retry
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
  });

  it("a refund too old for PayPal's duplicate protection is left to a person", async () => {
    const w = await mk();
    const { m1 } = await paused(w);
    const cancel = () => w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" });
    w.pp.failRefund = "after";
    await expect(cancel()).rejects.toThrow(/timeout/);
    w.clock.advance(6 * 3600_000);
    await expect(cancel()).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(w.pp.refundIds).toHaveLength(1);

    // The person finds it in PayPal and records it; the cancellation then finishes without another call.
    const [row] = await w.db.select().from(refunds);
    await w.c.treasury.resolveUnconfirmedRefund({ refundId: row.id, paypalRefundId: "REF-SEEN", actor: "admin:cli" });
    await cancel();
    expect(w.pp.refundIds).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("CANCELLED");
    expect((await w.c.reconciliation.run()).mismatches).toEqual([]);
  });

  it("an old refund PayPal never made is closed by a person, then made with a fresh id", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const cancel = () => w.c.releases.cancelPaused({ milestoneId: m1, payerId: "usr_ravi" });
    w.pp.failRefund = "before";
    await expect(cancel()).rejects.toThrow("ECONNRESET");
    w.pp.failRefund = undefined;
    w.clock.advance(6 * 3600_000);
    await w.c.treasury.resolveUnconfirmedRefund({ refundId: (await w.db.select().from(refunds))[0].id, actor: "admin:cli" });
    await cancel();
    expect(new Set(w.pp.refundIds).size).toBe(2);
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
  });

  it("dispute: a timed-out refund is finished by an admin without a second payout or a second decision", async () => {
    const w = await mk();
    const { jobId, m1, disputeId } = await escalated(w);
    w.pp.failRefund = "after";
    await expect(decide(w, disputeId)).rejects.toThrow(/timeout/);
    expect((await w.db.select().from(disputes))[0].status).toBe("ADMIN_RESOLVED");
    w.pp.failRefund = undefined;
    w.clock.advance(61_000);
    expect((await w.c.reconciliation.run()).mismatches.map((m) => m.kind)).toEqual(expect.arrayContaining(["refund_unconfirmed", "settlement_unfinished"]));
    await expect(decide(w, disputeId, 3000)).rejects.toMatchObject({ code: "INVALID_STATE" }); // the decision stands

    await Promise.allSettled([w.c.disputes.finishSettlement({ disputeId, adminId: "usr_meera" }), w.c.disputes.finishSettlement({ disputeId, adminId: "usr_meera" })]);
    expect((await w.db.select().from(disputes))[0].status).toBe("EXECUTED");
    expect((await msRow(w, m1)).status).toBe("RESOLVED");
    expect(w.pp.payoutIds).toHaveLength(1);
    expect(new Set(w.pp.refundIds).size).toBe(1);
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    expect((await w.c.attestations.chain(jobId)).filter((a) => a.payload.event === "dispute_settled")).toHaveLength(1);
    expect((await w.c.reconciliation.run()).mismatches).toEqual([]);
  });

  it("dispute: a payout that failed ambiguously is not sent again, and the payer still gets the refund", async () => {
    const w = await mk();
    const { disputeId } = await escalated(w);
    w.pp.failPayout = "after";
    await expect(decide(w, disputeId)).rejects.toThrow(/timeout/);
    expect(w.pp.refundIds).toHaveLength(0);
    w.pp.failPayout = undefined;
    await w.c.disputes.finishSettlement({ disputeId, adminId: "usr_meera" });
    expect(w.pp.payoutIds).toHaveLength(1);
    expect(w.pp.refundIds).toHaveLength(1);
    expect((await w.db.select().from(disputes))[0].status).toBe("EXECUTED");
    expect(w.c.events.recent(`job:${(await msRow(w, (await w.db.select().from(disputes))[0].milestoneId)).jobId}`).at(-1)?.message).toMatch(/PayPal has not confirmed the worker's .* payout yet/);
    // The lost answer is recovered with the same request id: one payout at PayPal, booked once.
    w.clock.advance(61_000);
    await w.c.reconciliation.repairInFlight();
    expect(w.pp.payoutIds).toHaveLength(2);
    expect(new Set(w.pp.payoutIds).size).toBe(1);
    expect((await w.db.select().from(payouts))[0].status).toBe("SUCCEEDED");
    expect((await w.c.reconciliation.run()).mismatches).toEqual([]);
  });

  // Found on the PayPal sandbox (flow F24): PayPal had paid, but the payout stayed FAILED and was never booked.
  const lostPayout = async (w: W, when: "before" | "after") => {
    const x = await verifiedMilestone(w);
    w.pp.failPayout = when;
    w.clock.advance(20_000);
    await w.c.releases.processDueWindows();
    w.pp.failPayout = undefined;
    w.clock.advance(61_000);
    return x;
  };

  it.each(["before", "after"] as const)("a payout whose answer was lost (%s PayPal acted) is reported, then finished with the same id and booked once", async (when) => {
    const w = await mk();
    const { jobId, m1 } = await lostPayout(w, when);
    expect((await w.c.reconciliation.run()).mismatches).toContainEqual(expect.objectContaining({ kind: "payout_unconfirmed" }));
    await Promise.all([w.c.reconciliation.repairInFlight(), w.c.reconciliation.repairInFlight()]);
    expect(w.pp.payoutIds).toHaveLength(2);
    expect(new Set(w.pp.payoutIds).size).toBe(1);
    expect(w.pp.drainOutbox().filter((e) => e.eventType === "PAYMENT.PAYOUTS-ITEM.SUCCEEDED")).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("RELEASED");
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
    expect((await w.db.select().from(deadLetters))[0].resolvedAt).not.toBeNull();
    expect((await w.c.reconciliation.run()).mismatches).toEqual([]);
  });

  it("a lost payout answer is also settled by PayPal's webhook, without another request", async () => {
    const w = await mk();
    const { m1 } = await lostPayout(w, "after");
    await w.c.deliverMockWebhooks();
    await w.c.reconciliation.repairInFlight();
    expect(w.pp.payoutIds).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("RELEASED");
  });

  it("a lost payout is not repeated after a day, nor when the guard no longer allows it: a person decides", async () => {
    const w = await mk();
    await lostPayout(w, "before");
    w.clock.advance(25 * 3600_000);
    await w.c.reconciliation.repairInFlight();
    expect(w.pp.payoutIds).toHaveLength(1);
    expect((await w.c.reconciliation.run()).mismatches).toContainEqual(expect.objectContaining({ kind: "payout_unconfirmed" }));

    const v = await mk();
    await lostPayout(v, "before");
    const { mandates } = await import("@/core/db/schema");
    await v.db.update(mandates).set({ subjectId: "job_other" }).where(eq(mandates.type, "payment")); // G3 finds no Payment Mandate
    await v.c.reconciliation.repairInFlight();
    v.clock.advance(61_000);
    await v.c.reconciliation.repairInFlight();
    expect(v.pp.payoutIds).toHaveLength(1);
    expect((await v.c.reconciliation.run()).mismatches).toContainEqual(expect.objectContaining({ kind: "payout_unconfirmed" }));
  });

  it("a payout PayPal refuses is failed at once and never repeated", async () => {
    const w = await mk();
    const { m1 } = await verifiedMilestone(w);
    let calls = 0;
    w.pp.createPayout = async () => {
      calls++;
      throw new PayPalApiError(400, "Receiver is invalid or does not match with type");
    };
    w.clock.advance(20_000);
    await w.c.releases.processDueWindows();
    w.clock.advance(61_000);
    await w.c.reconciliation.repairInFlight();
    expect(calls).toBe(1);
    expect((await w.db.select().from(releases).where(eq(releases.milestoneId, m1)))[0].status).toBe("PAYOUT_FAILED");
  });

  it("a crash after the claim but before PayPal was called: the timer pays it, once", async () => {
    const w = await mk();
    const { jobId, m1 } = await paused(w);
    const real = w.c.treasury.executeRelease.bind(w.c.treasury);
    w.c.treasury.executeRelease = async () => {
      throw new Error("process killed");
    };
    await expect(w.c.releases.resumePaused({ milestoneId: m1, payerId: "usr_ravi" })).rejects.toThrow("process killed");
    w.c.treasury.executeRelease = real;
    await w.c.releases.processDueWindows();
    expect(w.pp.payoutIds).toHaveLength(0); // the request that claimed it may still be running
    w.clock.advance(61_000);
    await w.c.releases.processDueWindows();
    await w.c.releases.processDueWindows();
    expect(w.pp.payoutIds).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("RELEASED");
    expect(await escrow(w, jobId)).toBe(10200 - 4080);
  });

  it("a crash while PayPal was being asked for a payout is reported, not repeated", async () => {
    const w = await mk();
    const { m1 } = await paused(w);
    await w.c.releases.resumePaused({ milestoneId: m1, payerId: "usr_ravi" });
    const [po] = await w.db.select().from(payouts);
    // What the row looks like if the process died before PayPal's answer was stored.
    await w.db.update(payouts).set({ status: "CREATED", paypalBatchId: null, paypalItemId: null }).where(eq(payouts.id, po.id));
    await w.db.update(releases).set({ status: "PAYOUT_PENDING" }).where(eq(releases.id, po.releaseId));
    await w.db.update(milestones).set({ status: "RELEASING" }).where(eq(milestones.id, m1));
    w.clock.advance(61_000);
    await w.c.releases.processDueWindows();
    expect((await w.c.reconciliation.run()).mismatches).toContainEqual(expect.objectContaining({ kind: "payout_unconfirmed", ref: po.id }));
    expect(w.pp.payoutIds).toHaveLength(1);
  });

  it("revoking the mandate while a payout is already going out does not pause it for a second payment", async () => {
    const w = await mk();
    const { m1 } = await verifiedMilestone(w);
    const { jobs, mandates } = await import("@/core/db/schema");
    const ms = await msRow(w, m1);
    const [m] = await w.db.select().from(mandates).limit(1);
    await w.db.update(jobs).set({ intentMandateId: m.id }).where(eq(jobs.id, ms.jobId));
    w.clock.advance(20_000);
    // The payout goes out after the revocation has read the milestone list but before it locks this milestone.
    const real = w.db.transaction.bind(w.db);
    w.db.transaction = (async (fn: Parameters<typeof real>[0]) => {
      w.db.transaction = real;
      await w.db.update(jobs).set({ intentMandateId: null }).where(eq(jobs.id, ms.jobId)); // the borrowed mandate is not an Intent Mandate, so G3 must not read it
      await w.c.releases.processDueWindows();
      return real(fn);
    }) as typeof real;
    expect(await w.c.releases.pauseForMandate(m.id, "test")).toBe(0);
    expect(w.pp.payoutIds).toHaveLength(1);
    expect((await msRow(w, m1)).status).toBe("RELEASED");
  });
});
