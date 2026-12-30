// The 200 real photos of eval/real-data/manifest.json. They are not in git: `pnpm eval:real fetch` downloads each one from
// its public source and checks its SHA-256, so everyone scores the same bytes.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import manifest from "./manifest.json";

export type Split = "dev" | "final";
export interface Photo {
  id: string;
  split: Split;
  /** reused: already paid for on another job, and copied by the cheat. genuine: a worker's own new photo. */
  role: "reused" | "genuine";
  kind: string;
  place?: string;
  placeKind?: string;
  source: string;
  /** offset and bytes: where the photo sits inside the published .tar, so only that part is downloaded. */
  fetch: { url: string; offset?: number; bytes?: number };
  page: string;
  title: string;
  author: string;
  licence: string;
  sha256: string;
}

export const PHOTOS = manifest as Photo[];
const DIR = ".data/real-photos";
const fileOf = (p: Photo) => path.join(DIR, `${p.id}.jpg`);
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function download(p: Photo): Promise<void> {
  if (existsSync(fileOf(p)) && sha256(readFileSync(fileOf(p))) === p.sha256) return;
  const { url, offset, bytes } = p.fetch;
  const res = await fetch(url, { headers: offset === undefined ? {} : { Range: `bytes=${offset}-${offset + bytes! - 1}` }, signal: AbortSignal.timeout(60_000) });
  // A server that ignored the range would send the whole 1 GB archive.
  if (res.status !== (offset === undefined ? 200 : 206)) throw new Error(`${p.id}: ${url} answered ${res.status}`);
  const body = new Uint8Array(await res.arrayBuffer());
  if (sha256(body) !== p.sha256) throw new Error(`${p.id}: the file at the source has changed (SHA-256 differs)`);
  writeFileSync(fileOf(p), body);
}

export async function fetchAll(): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  const queue = [...PHOTOS];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let p = queue.pop(); p; p = queue.pop()) await download(p);
  }));
  console.log(`${PHOTOS.length} photos present in ${DIR}, every SHA-256 matches`);
}

/** The photo as a phone would send it: upright JPEG, without the metadata of the source file. */
export async function loadPhoto(p: Photo): Promise<Buffer> {
  if (!existsSync(fileOf(p))) throw new Error(`Photo ${p.id} is missing. Run: pnpm eval:real fetch`);
  const bytes = readFileSync(fileOf(p));
  if (sha256(bytes) !== p.sha256) throw new Error(`Photo ${p.id} differs from the manifest. Run: pnpm eval:real fetch`);
  return sharp(bytes).rotate().flatten({ background: "#fff" }).toColorspace("srgb").jpeg({ quality: 92 }).toBuffer();
}
