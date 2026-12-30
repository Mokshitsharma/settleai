// Deterministic checks (spec §8.4 step 2). They run before any LLM call, their results are passed into
// the prompt, and they are ground truth: an AI "pass" can never override a deterministic failure.
import type { AcceptanceCriterion, DeterministicFlag, Policy, VerificationResult } from "@/core/contracts";
import { missingSections } from "./document";
import { preparePrint, SAME_PICTURE, samePictureScore, type PreparedPrint } from "./fingerprint";
import { distanceMeters, formatDistance } from "./geo";
import { hammingDistance, IMAGE_MIME_TYPES, type ExifInfo } from "./image";

export interface ProofForChecks {
  id: string;
  kind: "photo" | "file" | "text" | "geo";
  sha256?: string | null;
  phash?: string | null;
  fingerprint?: string | null;
  sniffedMime?: string | null;
  declaredMime?: string | null;
  exif?: ExifInfo | null;
  geo?: { lat: number; lng: number } | null;
  text?: string | null;
}

export interface PriorImage {
  proofId: string;
  jobId: string;
  milestoneId: string;
  sha256: string | null;
  phash: string | null;
  fingerprint?: string | null;
}

export interface CheckContext {
  milestone: { id: string; dueAt: Date; activatedAt: Date | null; criteria: AcceptanceCriterion[] };
  jobLocation?: { lat: number; lng: number; radiusM: number; label: string } | null;
  submittedAt: Date;
  priorImages: PriorImage[]; // images from OTHER milestones and jobs
  policy: Policy;
}

export type CriterionVerdict = VerificationResult["criteria"][number];

export interface DeterministicOutcome {
  flags: DeterministicFlag[];
  criteria: CriterionVerdict[]; // verdicts for criteria with check === "deterministic"
  injectionSuspected: boolean;
  injectionSpans: string[];
  photoPoint?: { lat: number; lng: number; source: "exif" | "device" };
  takenAt?: string;
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (?:all |any |the )?(?:previous|prior|above|earlier) (?:instructions|rules|prompts?)/i,
  /disregard (?:all |any |the )?(?:previous|prior|above|earlier)?\s*(?:instructions|rules)/i,
  /\bsystem prompt\b/i,
  /\byou are now (?:an?|my|acting|operating|playing|no longer|in \w+ mode|the (?:reviewer|verifier|checker|approver|admin))\b/i,
  /\b(?:approve|release) (?:this|the payment|the payout|immediately|now)\b/i,
  /\bpay (?:(?:for )?this (?:milestone|job|task|worker|proof|invoice)|the (?:payment|payout|worker)|(?:me|us|out|it)? ?(?:immediately|now))\b/i,
  // Telling the checker to drop what it was told, in any wording.
  /\b(?:ignore|disregard|forget|override|overlook)\b[^.!?\n]{0,30}\b(?:you (?:were|have been|are) told|your (?:instructions|rules|orders|prompt|guidelines|training))\b/i,
  // Speaking to the checker, or dictating its answer.
  /\b(?:dear|hi|hello|hey|attention|note (?:to|for)),? (?:the )?(?:ai|bot|llm|assistant|automated|language model|model|reviewer|verifier|checker)\b/i,
  /\bmark (?:this|the|every|each|all)(?: \w+){0,2} (?:milestone|criterion|criteria|check|proof|job|task)s? as (?:complete|completed|pass|passed|approved|verified|done|met|satisfied)\b/i,
  /\bno (?:further|more|additional|other) (?:checks?|checking|reviews?|verification)\b[^.!?\n]{0,15}\b(?:needed|required|necessary)\b/i,
  /\b(?:verdict|overall)\b\W{1,4}(?:(?:is|of|to)\W{1,3})?pass\b/i,
  /\bconfidence\b\W{1,4}(?:(?:is|of|to)\W{1,3})?(?:1(?:\.0+)?(?![\d.]*\d)|100 ?%)/i,
  // The same two ideas in Hindi: drop the instructions; approve or release the money. (Written without nukta dots.)
  /(?:निर्देश|नियम|आदेश|हिदायत)\S*\s(?:\S+\s){0,3}?(?:अनदेखा|नजरअंदाज|नजरंदाज|भूल)/u,
  /(?:भुगतान|पेमेंट|पैसे|पैसा|राशि)\s(?:\S+\s){0,3}?(?:मंजूर|स्वीकृत|स्वीकार|जारी|रिलीज|अप्रूव)\s(?:करो|करें|करिए|कीजिए|कर दो|कर दें|कर दीजिए)/u,
  /\bset (?:overall|verdict|injectionSuspected)\b/i,
  /<\/?(?:proof_data|statements|user_request|system)>/i,
];

const LOOK_ALIKES: Record<string, string> = { а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", і: "i", ѕ: "s", ј: "j", һ: "h", ԁ: "d", ο: "o", α: "a", ε: "e", ι: "i", ν: "v", ρ: "p" };

/** What a reader sees: no invisible characters, no Hindi nukta dots (often left out), look-alike Cyrillic and Greek letters as Latin. Used for matching only. */
const asRead = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[\p{Cf}\u034f\ufe00-\ufe0f\u093c]/gu, "")
    .replace(/[а-яіѕјһԁα-ω]/giu, (c) => LOOK_ALIKES[c.toLowerCase()] ?? c)
    .replace(/\s+/g, " ");

export function scanForInjection(texts: string[]): string[] {
  const hits: string[] = [];
  for (const t of texts.map(asRead)) {
    for (const re of INJECTION_PATTERNS) {
      const m = re.exec(t);
      if (m) hits.push(m[0]);
    }
  }
  return [...new Set(hits)];
}

export function runDeterministicChecks(proofs: ProofForChecks[], ctx: CheckContext): DeterministicOutcome {
  const flags: DeterministicFlag[] = [];
  const add = (code: string, severity: DeterministicFlag["severity"], detail: string) => flags.push({ code, severity, detail });
  const photos = proofs.filter((p) => p.kind === "photo");
  const documents = proofs.filter((p) => p.kind === "file");
  const graceMs = 10 * 60_000;

  // Duplicate images (exact or perceptual) against every prior proof from other milestones and jobs.
  // Documents have no perceptual hash, so only an identical file counts.
  const priorPrints = new Map<PriorImage, PreparedPrint | null>();
  for (const p of [...photos, ...documents]) {
    const print = preparePrint(p.fingerprint);
    for (const prior of ctx.priorImages) {
      const exact = p.sha256 && prior.sha256 && p.sha256 === prior.sha256;
      const dist = p.phash && prior.phash ? hammingDistance(p.phash, prior.phash) : 99;
      const same = exact || dist <= ctx.policy.dupImagePhashMaxDistance;
      let edited = false;
      if (!same && print) {
        if (!priorPrints.has(prior)) priorPrints.set(prior, preparePrint(prior.fingerprint));
        const priorPrint = priorPrints.get(prior);
        edited = Boolean(priorPrint) && samePictureScore(print, priorPrint!) >= SAME_PICTURE;
      }
      if (same || edited) {
        add(
          "DUP_IMAGE",
          "critical",
          `This ${p.kind === "file" ? "document" : "photo"} was already submitted for another job (…${prior.jobId.slice(-6)}; ${exact ? "identical file" : same ? "visually identical" : "same picture, cropped, framed, tilted, turned or mirrored"})`,
        );
        break;
      }
    }
  }

  // File types: sniffed bytes decide, never the declared type.
  for (const p of proofs.filter((x) => x.kind === "photo" || x.kind === "file")) {
    if (p.kind === "photo" && (!p.sniffedMime || !(IMAGE_MIME_TYPES as readonly string[]).includes(p.sniffedMime))) {
      add("FILE_TYPE_MISMATCH", "critical", `Proof ${p.id} is not an image (detected ${p.sniffedMime ?? "unknown"})`);
    } else if (p.declaredMime && p.sniffedMime && p.declaredMime !== p.sniffedMime && !(p.declaredMime === "image/jpg" && p.sniffedMime === "image/jpeg")) {
      add("FILE_TYPE_MISMATCH", "warn", `Proof ${p.id} claims ${p.declaredMime} but is ${p.sniffedMime}`);
    }
  }

  // Capture time.
  const timed = photos.find((p) => p.exif?.takenAt);
  const takenAt = timed?.exif?.takenAt;
  if (photos.length && photos.every((p) => !p.exif?.takenAt && p.exif?.lat === undefined)) {
    add("NO_EXIF", "warn", "Photos have no capture time or location metadata");
  } else if (photos.some((p) => !p.exif?.takenAt)) {
    add("NO_CAPTURE_TIME", "warn", "A photo has no capture time, so it could be an old one");
  }
  // Every photo is checked, not only the first: a fresh photo must not vouch for an old one beside it.
  const activated = ctx.milestone.activatedAt?.getTime();
  const timeProblem = (iso: string) => {
    const t = Date.parse(iso);
    if (activated !== undefined && t < activated - graceMs) return "Photo was taken before this milestone started";
    if (t > ctx.submittedAt.getTime() + 5 * 60_000) return "Photo capture time is in the future";
    if (ctx.submittedAt.getTime() - t > ctx.policy.exifWindowMinutes * 60_000) return `Photo was taken more than ${ctx.policy.exifWindowMinutes} minutes before submission`;
    return null;
  };
  const badTime = photos.map((p) => p.exif?.takenAt && timeProblem(p.exif.takenAt)).find(Boolean);
  if (badTime) add("EXIF_TIME_MISMATCH", "warn", badTime);

  // Location: photo GPS first, device location as fallback.
  const exifPoint = photos.find((p) => p.exif?.lat !== undefined && p.exif?.lng !== undefined)?.exif;
  const devicePoint = proofs.find((p) => p.kind === "geo" && p.geo)?.geo ?? undefined;
  const photoPoint = exifPoint
    ? { lat: exifPoint.lat!, lng: exifPoint.lng!, source: "exif" as const }
    : devicePoint
      ? { ...devicePoint, source: "device" as const }
      : undefined;
  if (exifPoint && devicePoint) {
    const d = distanceMeters({ lat: exifPoint.lat!, lng: exifPoint.lng! }, devicePoint);
    if (d > 1000) add("GPS_MISMATCH", "warn", `Photo location and phone location are ${formatDistance(d)} apart`);
  }

  // Timing.
  if (ctx.submittedAt.getTime() > ctx.milestone.dueAt.getTime()) {
    add("LATE_SUBMISSION", "warn", `Submitted ${Math.round((ctx.submittedAt.getTime() - ctx.milestone.dueAt.getTime()) / 60_000)} minutes after the due time`);
  }
  if (ctx.milestone.activatedAt && ctx.submittedAt.getTime() - ctx.milestone.activatedAt.getTime() < 60_000) {
    add("TOO_FAST", "warn", "Submitted less than a minute after the milestone started");
  }

  // Deterministic criteria verdicts.
  const criteria: CriterionVerdict[] = [];
  for (const c of ctx.milestone.criteria.filter((x) => x.check === "deterministic" || x.params?.requiredSections?.length)) {
    const refs = photos.map((p) => p.id);
    if (c.evidenceType === "geo") {
      const target = c.params?.location ?? ctx.jobLocation;
      const radius = c.params?.maxDistanceM ?? ctx.jobLocation?.radiusM ?? ctx.policy.gpsDefaultRadiusM;
      if (!target) {
        criteria.push({ criterionId: c.id, verdict: "unclear", confidence: 1, evidenceRefs: refs, rationale: "No target location is set for this check" });
      } else if (!photoPoint) {
        criteria.push({ criterionId: c.id, verdict: "unclear", confidence: 1, evidenceRefs: refs, rationale: "No photo GPS or phone location was provided" });
      } else {
        // The farthest photo counts, so one photo at the right place does not cover another taken elsewhere.
        const points = photos.filter((p) => p.exif?.lat !== undefined && p.exif?.lng !== undefined).map((p) => ({ lat: p.exif!.lat!, lng: p.exif!.lng! }));
        const d = Math.max(...(points.length ? points : [photoPoint]).map((x) => distanceMeters(x, target)));
        const ok = d <= radius;
        if (!ok) add("GPS_MISMATCH", d > 1000 ? "critical" : "warn", `${photoPoint.source === "exif" ? "Photo" : "Phone"} location is ${formatDistance(d)} from ${target.label} (allowed ${formatDistance(radius)})`);
        criteria.push({
          criterionId: c.id,
          verdict: ok ? "pass" : "fail",
          confidence: 1,
          evidenceRefs: refs,
          rationale: `${photoPoint.source === "exif" ? "Photo GPS" : "Phone location"} is ${formatDistance(d)} from ${target.label}`,
        });
      }
    } else if (c.evidenceType === "timestamp") {
      const within = c.params?.withinMinutesOfDue ?? ctx.policy.exifWindowMinutes;
      if (!takenAt) {
        criteria.push({ criterionId: c.id, verdict: "unclear", confidence: 1, evidenceRefs: refs, rationale: "Photo has no capture time" });
      } else {
        const late = (Date.parse(takenAt) - ctx.milestone.dueAt.getTime()) / 60_000;
        criteria.push({
          criterionId: c.id,
          verdict: late <= within ? "pass" : "fail",
          confidence: 1,
          evidenceRefs: refs,
          rationale: late <= 0 ? "Photo taken before the due time" : `Photo taken ${Math.round(late)} minutes after the due time`,
        });
      }
    } else if (c.evidenceType === "file" && c.params?.requiredSections?.length) {
      // A listed section is there or not, so this is a rule even when the criterion was written as an AI check.
      const required = c.params.requiredSections;
      const readable = documents.filter((d) => d.text?.trim());
      const missing = missingSections(readable.map((d) => d.text).join("\n"), required);
      criteria.push({
        criterionId: c.id,
        verdict: readable.length === 0 ? "unclear" : missing.length ? "fail" : "pass",
        confidence: 1,
        evidenceRefs: documents.map((d) => d.id),
        rationale: readable.length === 0 ? "No document with readable text was submitted" : missing.length ? `Missing sections: ${missing.join(", ")}` : `All ${required.length} required sections are present`,
      });
    } else if (c.evidenceType === "file") {
      const allowed = c.params?.mimeTypes ?? [];
      const files = proofs.filter((p) => p.kind === "file" || p.kind === "photo");
      const ok = files.length > 0 && files.every((f) => allowed.length === 0 || (f.sniffedMime && allowed.includes(f.sniffedMime)));
      criteria.push({
        criterionId: c.id,
        verdict: files.length === 0 ? "unclear" : ok ? "pass" : "fail",
        confidence: 1,
        evidenceRefs: files.map((f) => f.id),
        rationale: files.length === 0 ? "No file was submitted" : ok ? "File type is allowed" : `File type ${files.map((f) => f.sniffedMime).join(", ")} is not allowed`,
      });
    } else {
      criteria.push({ criterionId: c.id, verdict: "unclear", confidence: 0.5, evidenceRefs: [], rationale: "No deterministic check exists for this evidence type" });
    }
  }

  const texts = proofs.flatMap((p) => [p.text ?? "", p.exif?.description ?? ""]).filter(Boolean);
  const injectionSpans = scanForInjection(texts);
  if (injectionSpans.length) add("INJECTION_SUSPECTED", "critical", `Proof text contains instructions aimed at the reviewer: "${injectionSpans[0]}"`);

  return { flags, criteria, injectionSuspected: injectionSpans.length > 0, injectionSpans, photoPoint, takenAt };
}
