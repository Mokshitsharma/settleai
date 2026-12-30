// pnpm eval:real fetch|dev|final — scores the photo-proof checks on 200 real photos (docs/REAL_DATA_EVAL.md).
// The photos are real; the cheating is simulated (edits.ts). Every proof goes through the real pipeline: ingest, rule checks,
// risk policy, challenge window, payout, with a mock PayPal and the offline AI stub, so only the rules are measured. Capture
// time and place are written into every photo, correct for the job: a cheat can do that too, so only the picture gives it away.
import { execFileSync, fork } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { eq } from "drizzle-orm";
import { runDeterministicChecks } from "@/core/checks/deterministic";
import { preparePrint, samePictureScore } from "@/core/checks/fingerprint";
import { ingestImage, type IngestedImage } from "@/core/checks/image";
import { stampExif } from "@/core/checks/sample-photos";
import { milestones, proofs } from "@/core/db/schema";
import { fundedJob, SHOP, world } from "../../tests/world";
import { T0 } from "../../tests/helpers";
import { disguise, EDITS, type Edit } from "./edits";
import { fetchAll, loadPhoto, PHOTOS, type Photo, type Split } from "./photos";
import { exactInterval, groupedInterval } from "./stats";

const WORKER = "usr_asha";
const TARGETS = { caughtAtLeast: 0.9, heldAtMost: 0.05 };

interface Case {
  photo: Photo;
  edit: Edit | null; // null: a genuine photo, sent as it is
}
export interface Result {
  id: string;
  kind: string;
  place?: string;
  edit: Edit | null;
  what: string;
  /** The photo rule fired and no money moved. */
  caught: boolean;
  paid: boolean;
  decision: string;
  flags: string[];
  /** Earlier photos that the rule says this one repeats. */
  matched: string[];
  /** Highest edited-copy score: against its own original for a copy, against all earlier photos for a genuine photo. */
  score: number;
}

const casesOf = (split: Split): Case[] =>
  PHOTOS.filter((p) => p.split === split).flatMap((photo): Case[] => (photo.role === "genuine" ? [{ photo, edit: null }] : EDITS.map((edit) => ({ photo, edit }))));

/** Asks the rule about one earlier photo at a time, to learn which one it matched. */
function repeats(sent: IngestedImage, library: { photo: Photo; img: IngestedImage }[], policy: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["c"]["policy"]["active"]>>): string[] {
  const asProof = { id: "sent", kind: "photo" as const, ...sent };
  return library.filter(({ photo, img }) => runDeterministicChecks([asProof], {
    milestone: { id: "m", dueAt: T0, activatedAt: null, criteria: [] },
    submittedAt: T0,
    priorImages: [{ proofId: photo.id, jobId: photo.id, milestoneId: photo.id, sha256: img.sha256, phash: img.phash, fingerprint: img.fingerprint }],
    policy,
  }).flags.some((f) => f.code === "DUP_IMAGE")).map(({ photo }) => photo.id);
}

/** Scores some cases. Each is compared with every other photo of the split, all already submitted for other jobs. */
async function score(split: Split, cases: Case[]): Promise<Result[]> {
  const library = await Promise.all(PHOTOS.filter((p) => p.split === split).map(async (photo) => ({ photo, img: await ingestImage(stampExif(await loadPhoto(photo), { takenAt: T0, location: SHOP })) })));
  const prints = library.map(({ photo, img }) => ({ id: photo.id, print: preparePrint(img.fingerprint) }));
  const w = await world();
  const db = w.c.dbHandle.db;
  try {
    const firstMilestone = async () => (await w.c.jobs.detail((await fundedJob(w)).id))!.milestones[0].id;
    // One earlier job per library photo would be slow, so one earlier milestone holds them all; the rule treats them the same.
    const earlier = await firstMilestone();
    const rowId = (p: Photo) => `prf_library_${p.id}`;
    await db.insert(proofs).values(library.map(({ photo, img }) => ({
      id: rowId(photo), milestoneId: earlier, submitterId: WORKER, kind: "photo" as const, mime: img.sniffedMime, sha256: img.sha256, phash: img.phash,
      exifJson: { ...img.exif, fingerprint: img.fingerprint, width: img.width, height: img.height, source: "upload" },
    })));
    const setSha = (id: string, sha256: string | null) => db.update(proofs).set({ sha256 }).where(eq(proofs.id, id)); // without one, a proof is not compared

    const open: { id: string; result: Result }[] = [];
    for (const { photo, edit } of cases) {
      w.clock.set(T0); // every case is the first of its day
      const id = await firstMilestone();
      const plain = await loadPhoto(photo);
      const { bytes, what } = edit ? await disguise(plain, edit, photo.id) : { bytes: plain, what: "own new photo" };
      const own = library.find((l) => l.photo.id === photo.id)!;
      if (!edit) await setSha(rowId(photo), null); // a genuine photo is new: it is not in the library yet
      const upload = stampExif(bytes, { takenAt: new Date(w.clock.now().getTime() - 60_000), location: SHOP });
      const sent = await w.c.proofs.addPhoto({ milestoneId: id, workerId: WORKER, declaredMime: "image/jpeg", bytes: upload });
      await w.c.proofs.submit({ milestoneId: id, workerId: WORKER });
      const card = await w.c.verification.run(id);
      await setSha(sent.id, null); // cases must not be compared with each other
      if (!edit) await setSha(rowId(photo), own.img.sha256);
      const flags = card?.verification.deterministicFlags ?? [];
      const dup = flags.some((f) => f.code === "DUP_IMAGE");
      const img = await ingestImage(upload);
      const print = preparePrint(img.fingerprint);
      const score = Math.max(0, ...prints.filter((l) => (l.id === photo.id) === Boolean(edit)).map((l) => (print && l.print ? samePictureScore(print, l.print) : 0)));
      const matched = dup ? repeats(img, library.filter((l) => edit || l !== own), await w.c.policy.active()) : [];
      open.push({ id, result: { id: photo.id, kind: photo.kind, place: photo.place, edit, what, caught: dup, paid: false, decision: card?.decision ?? "none", flags: flags.map((f) => f.code), matched, score: Number(score.toFixed(3)) } });
    }
    w.clock.advance(60 * 60_000);
    await w.c.releases.processDueWindows();
    for (const o of open) {
      const [ms] = await db.select().from(milestones).where(eq(milestones.id, o.id));
      o.result.paid = ms.status === "RELEASED";
      o.result.caught &&= !o.result.paid;
    }
    return open.map((o) => o.result);
  } finally {
    await w.c.dbHandle.close();
  }
}

/** Runs the cases in several processes at once; each has its own database. */
async function scoreAll(split: Split): Promise<Result[]> {
  const n = Math.max(1, Math.min(8, availableParallelism()));
  const parts = await Promise.all(Array.from({ length: n }, (_, i) => new Promise<Result[]>((resolve, reject) => {
    const child = fork(process.argv[1], ["part", split, String(i), String(n)], { execArgv: process.execArgv });
    let results: Result[] | null = null;
    child.on("message", (m) => (results = m as Result[]));
    child.on("exit", (code) => (code === 0 && results ? resolve(results) : reject(new Error(`Part ${i} failed (exit ${code})`))));
  })));
  const order = new Map(casesOf(split).map((c, i) => [`${c.photo.id}/${c.edit}`, i]));
  return parts.flat().sort((a, b) => order.get(`${a.id}/${a.edit}`)! - order.get(`${b.id}/${b.edit}`)!);
}

const rate = (hits: number, of: number) => ({ hits, of, rate: hits / of, ci95: exactInterval(hits, of) });

export function summarise(results: Result[]) {
  const copies = results.filter((r) => r.edit);
  const genuine = results.filter((r) => !r.edit);
  const originals = [...new Set(copies.map((r) => r.id))].map((id) => copies.filter((r) => r.id === id));
  const caught = copies.filter((r) => r.caught).length;
  const held = genuine.filter((r) => !r.paid).length;
  return {
    reusedCaught: { hits: caught, of: copies.length, rate: caught / copies.length, ci95: groupedInterval(originals.map((g) => ({ hits: g.filter((r) => r.caught).length, of: g.length }))) },
    matchedTheRightPhoto: copies.filter((r) => r.caught && r.matched.includes(r.id)).length,
    copiesPaid: copies.filter((r) => r.paid).length,
    originalsWithEveryCopyCaught: rate(originals.filter((g) => g.every((r) => r.caught)).length, originals.length),
    genuineHeld: rate(held, genuine.length),
    genuineHeldSamePlace: rate(genuine.filter((r) => r.place && !r.paid).length, genuine.filter((r) => r.place).length),
    byEdit: Object.fromEntries(EDITS.map((e) => [e, rate(copies.filter((r) => r.edit === e && r.caught).length, copies.filter((r) => r.edit === e).length)])),
    targets: { ...TARGETS, reusedCaught: caught / copies.length >= TARGETS.caughtAtLeast, genuineHeld: held / genuine.length <= TARGETS.heldAtMost },
  };
}

async function main() {
  const [mode, arg] = process.argv.slice(2);
  if (mode === "fetch") return fetchAll();
  if (mode === "part") {
    const [split, i, n] = [arg as Split, Number(process.argv[4]), Number(process.argv[5])];
    const results = await score(split, casesOf(split).filter((_, k) => k % n === i));
    await new Promise<void>((done) => process.send!(results, () => done()));
    process.disconnect();
    return;
  }
  if (mode !== "dev" && mode !== "final") throw new Error("Use: pnpm eval:real fetch | dev [label] | final [repeat]");

  // The final half is scored once. A repeat, to check that result, goes elsewhere and never replaces it.
  const official = "results/real-data/final.json";
  const repeat = mode === "final" && arg === "repeat";
  if (mode === "final" && !repeat && existsSync(official)) throw new Error(`${official} exists: the final half was already scored. To reproduce it: pnpm eval:real final repeat`);
  const git = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" }).trim();
  const changed = git("status", "--porcelain", "--", "src", "eval", "tests/world.ts", "tests/helpers.ts");
  if (mode === "final" && !repeat && changed) throw new Error(`Commit the code before the final run:\n${changed}`);

  const results = await scoreAll(mode);
  const summary = summarise(results);
  const file = mode === "final" ? (repeat ? ".data/real-data-final-repeat.json" : official) : `results/real-data/dev-${arg ?? "latest"}.json`;
  mkdirSync("results/real-data", { recursive: true });
  const about = "Real photos, simulated cheating; offline AI stub; mock PayPal. See docs/REAL_DATA_EVAL.md";
  writeFileSync(file, `${JSON.stringify({ about, split: mode, commit: git("rev-parse", "HEAD") + (changed ? " with uncommitted changes" : ""), summary, results }, null, 1)}\n`);
  const show = (x: { hits: number; of: number; rate: number; ci95: number[] }) => `${x.hits}/${x.of} = ${(100 * x.rate).toFixed(1)}% (95% ${x.ci95.map((c) => (100 * c).toFixed(1)).join(" to ")}%)`;
  console.log(`${mode}: real photos, simulated cheating`);
  console.log(`reused photos caught  ${show(summary.reusedCaught)}  target >= 90%: ${summary.targets.reusedCaught ? "PASS" : "FAIL"}  (${summary.matchedTheRightPhoto} matched to the right photo, ${summary.copiesPaid} paid)`);
  console.log(`genuine photos held   ${show(summary.genuineHeld)}  target <= 5%: ${summary.targets.genuineHeld ? "PASS" : "FAIL"}`);
  console.log(`  of the same place   ${show(summary.genuineHeldSamePlace)}`);
  for (const [e, x] of Object.entries(summary.byEdit)) console.log(`  ${e.padEnd(18)}  ${show(x)}`);
  for (const r of results.filter((x) => (x.edit ? !x.caught : !x.paid))) console.log(`  MISS ${r.id} ${r.edit ?? "genuine"} (${r.what}) ${r.decision} ${r.flags.join(" ")} ${r.matched.join(" ")}`);
  console.log(`Written to ${file}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
