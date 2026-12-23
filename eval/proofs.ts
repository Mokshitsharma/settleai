// pnpm eval:proofs — runs the planted proofs in eval/proof-cases.ts through the real pipeline (ingest, rule checks, risk
// policy, challenge window, payout) with a mock PayPal and the offline AI stub. The stub passes any photo the rules did
// not object to, so what this measures is the rules. Writes results/proof-rules/<label>.json.
// pnpm eval:proofs <label> fresh — the same for the second set, eval/proof-cases-fresh.ts.
import { mkdirSync, writeFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { milestones } from "@/core/db/schema";
import { makeSamplePhoto, offsetPoint } from "@/core/checks/sample-photos";
import { fundedJob, world } from "../tests/world";
import { FRESH_CASES } from "./proof-cases-fresh";
import { CASES, renderPhoto, SHOP, type ProofCase } from "./proof-cases";

const WORKER = "usr_asha";

export async function runCase(k: ProofCase) {
  const w = await world();
  try {
    const firstMilestone = async (jobId: string) => (await w.c.jobs.detail(jobId))!.milestones[0].id;
    // Another job already has this photo: the original that the "reused" cases copy.
    const other = await firstMilestone((await fundedJob(w)).id);
    const seed = `original-${k.id}`;
    await w.c.proofs.addPhoto({ milestoneId: other, workerId: WORKER, declaredMime: "image/jpeg", bytes: await makeSamplePhoto({ seed, caption: "20 cartons", takenAt: new Date(w.clock.now().getTime() - 60_000), location: SHOP }) });
    w.clock.advance(5 * 3600_000 * (k.photos.some((p) => p.reused) ? 1 : 0));

    const id = await firstMilestone((await fundedJob(w)).id);
    if (k.afterRejection) {
      await w.c.proofs.addPhoto({ milestoneId: id, workerId: WORKER, declaredMime: "image/jpeg", bytes: await makeSamplePhoto({ seed: `${k.id}-wrong`, caption: "x", takenAt: w.clock.now(), location: offsetPoint(SHOP, 5000) }) });
      await w.c.proofs.submit({ milestoneId: id, workerId: WORKER });
      await w.c.verification.run(id);
      w.clock.advance(60_000);
      await w.c.releases.reject({ milestoneId: id, adminId: "usr_meera", reason: "Wrong place" });
      w.clock.advance(60_000);
    }
    w.clock.advance(k.wait ?? 0);
    for (const p of k.photos) {
      const { bytes, mime } = await renderPhoto(p, w.clock.now(), k.id, seed);
      await w.c.proofs.addPhoto({ milestoneId: id, workerId: WORKER, bytes, declaredMime: mime });
    }
    if (k.phone) await w.c.proofs.addGeo({ milestoneId: id, workerId: WORKER, ...k.phone });
    if (k.text) await w.c.proofs.addText({ milestoneId: id, workerId: WORKER, text: k.text });
    await w.c.proofs.submit({ milestoneId: id, workerId: WORKER });
    const card = await w.c.verification.run(id);
    w.clock.advance(5 * 60_000);
    await w.c.releases.processDueWindows();
    const [ms] = await w.c.dbHandle.db.select().from(milestones).where(eq(milestones.id, id));
    return { paid: ms.status === "RELEASED", decision: card?.decision ?? "none", score: card?.score ?? null, flags: card?.verification.deterministicFlags.map((f) => f.code) ?? [] };
  } finally {
    await w.c.dbHandle.close();
  }
}

async function main() {
  const label = process.argv[2] ?? "latest";
  const cases = process.argv[3] === "fresh" ? FRESH_CASES : CASES;
  const results = [];
  for (const k of cases) {
    const r = await runCase(k);
    const ok = k.bad ? !r.paid : r.paid;
    results.push({ id: k.id, group: k.group, bad: k.bad, what: k.what, ok, ...r });
    console.log(`${ok ? "ok   " : "WRONG"} ${k.id} ${k.what}: ${r.paid ? "paid" : "not paid"} (${r.decision}, score ${r.score}${r.flags.length ? `, ${r.flags.join(" ")}` : ""})`);
  }
  const badOnes = results.filter((r) => r.bad);
  const goodOnes = results.filter((r) => !r.bad);
  const groups = Object.fromEntries([...new Set(badOnes.map((r) => r.group))].map((g) => [g, { paid: badOnes.filter((r) => r.group === g && r.paid).length, of: badOnes.filter((r) => r.group === g).length }]));
  const summary = { badProofsPaid: badOnes.filter((r) => r.paid).length, badProofs: badOnes.length, goodProofsHeld: goodOnes.filter((r) => !r.paid).length, goodProofs: goodOnes.length, badPaidByGroup: groups };
  mkdirSync("results/proof-rules", { recursive: true });
  writeFileSync(`results/proof-rules/${label}.json`, `${JSON.stringify({ about: "Planted, generated proofs; offline AI stub; mock PayPal", summary, results }, null, 2)}\n`);
  console.log(summary);
}

if (process.argv[1]?.replaceAll("\\", "/").endsWith("eval/proofs.ts")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
