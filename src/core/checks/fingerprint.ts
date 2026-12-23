// Finds a photo that was used before and then edited: cropped, framed, mirrored, turned, tinted or stretched. The 64-bit
// hash in image.ts only survives saving again, resizing and small changes, so each photo also keeps a 32x32 grey copy.
// Two photos match when some window of one lines up with the whole of the other, in any of the eight ways to turn or
// mirror a picture. The search is a coarse grid of windows, then small steps from the best few.
import sharp from "sharp";

const SIDE = 32;
const POINTS = 16; // for the final score
const COARSE = 8; // for the first look at every window
/** Windows below this in the first look are not worth refining; real copies score well above it. */
const WORTH_REFINING = 0.75;
/** Smallest share of a side that must be left: below this, too little of the picture remains to claim it is the same one. */
const MIN_WINDOW = 0.55;
/**
 * Score from which two photos count as the same picture. Set on 1,770 pairs of different generated photos (highest
 * 0.915), 252 pairs of different real pictures (highest 0.897) and cropped, turned and framed copies (0.99 and up).
 */
export const SAME_PICTURE = 0.96;
/** Pictures with less contrast than this (grey levels) have nothing to compare. */
const MIN_CONTRAST = 6;

type Window = [x: number, y: number, w: number, h: number];

/** 32x32 grey copy of the upright photo, base64. */
export async function fingerprint(bytes: Uint8Array): Promise<string> {
  const data = await sharp(bytes, { limitInputPixels: 50_000_000 }).rotate().flatten({ background: "#fff" }).grayscale().resize(SIDE, SIDE, { fit: "fill" }).raw().toBuffer();
  return data.toString("base64");
}

function decode(print: string): Uint8Array | null {
  const d = Buffer.from(print, "base64");
  return d.length === SIDE * SIDE ? d : null;
}

/** The eight ways to turn or mirror a square picture. */
function orientations(p: Uint8Array): Uint8Array[] {
  const n = SIDE - 1;
  const maps: ((x: number, y: number) => [number, number])[] = [
    (x, y) => [x, y], (x, y) => [n - x, y], (x, y) => [x, n - y], (x, y) => [n - x, n - y],
    (x, y) => [y, x], (x, y) => [n - y, x], (x, y) => [y, n - x], (x, y) => [n - y, n - x],
  ];
  return maps.map((f) => Uint8Array.from({ length: SIDE * SIDE }, (_, i) => {
    const [x, y] = f(i % SIDE, Math.floor(i / SIDE));
    return p[y * SIDE + x];
  }));
}

/** A window of the picture read at n x n places, with mean 0 and length 1. Null when it is nearly flat. */
function sample(p: Uint8Array, [wx, wy, ww, wh]: Window, n = POINTS): Float64Array | null {
  const out = new Float64Array(n * n);
  let sum = 0;
  for (let j = 0; j < n; j++) {
    const y = Math.min(SIDE - 1, Math.max(0, (wy + ((j + 0.5) / n) * wh) * SIDE - 0.5));
    const y0 = Math.min(SIDE - 2, Math.floor(y));
    const fy = y - y0;
    for (let i = 0; i < n; i++) {
      const x = Math.min(SIDE - 1, Math.max(0, (wx + ((i + 0.5) / n) * ww) * SIDE - 0.5));
      const x0 = Math.min(SIDE - 2, Math.floor(x));
      const fx = x - x0;
      const k = y0 * SIDE + x0;
      const v = (p[k] * (1 - fx) + p[k + 1] * fx) * (1 - fy) + (p[k + SIDE] * (1 - fx) + p[k + SIDE + 1] * fx) * fy;
      out[j * n + i] = v;
      sum += v;
    }
  }
  const mean = sum / out.length;
  let sq = 0;
  for (let i = 0; i < out.length; i++) sq += (out[i] -= mean) ** 2;
  if (Math.sqrt(sq / out.length) < MIN_CONTRAST) return null;
  const len = Math.sqrt(sq);
  for (let i = 0; i < out.length; i++) out[i] /= len;
  return out;
}

const dot = (a: Float64Array, b: Float64Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

const SPANS: [number, number][] = [[0, 1], ...[0.85, 0.7].flatMap((w) => [0, 0.5, 1].map((o): [number, number] => [(1 - w) * o, w]))];
const GRID: Window[] = SPANS.flatMap(([x, w]) => SPANS.map(([y, h]): Window => [x, y, w, h]));
const FULL: Window = [0, 0, 1, 1];
/** Moves each edge of a window in or out on its own (x, y, width, height). */
const EDGE_MOVES = [[1, 0, -1, 0], [-1, 0, 1, 0], [0, 1, 0, -1], [0, -1, 0, 1], [0, 0, 1, 0], [0, 0, -1, 0], [0, 0, 0, 1], [0, 0, 0, -1]];

export interface PreparedPrint {
  print: Uint8Array;
  turned: { rough: Float64Array; full: Float64Array }[];
  windows: { w: Window; v: Float64Array }[];
}

/** The part of the work that needs only one photo, so a new photo is prepared once and compared with many. */
export function preparePrint(fingerprint: string | null | undefined): PreparedPrint | null {
  const print = fingerprint ? decode(fingerprint) : null;
  if (!print) return null;
  const turned = orientations(print).flatMap((p) => {
    const [rough, full] = [sample(p, FULL, COARSE), sample(p, FULL)];
    return rough && full ? [{ rough, full }] : [];
  });
  const windows = GRID.flatMap((w) => {
    const v = sample(print, w, COARSE);
    return v ? [{ w, v }] : [];
  });
  return { print, turned, windows };
}

/** Best correlation between the whole of `whole`, in any orientation, and any window of `part`. */
function bestWindow(whole: PreparedPrint, part: PreparedPrint): number {
  const starts: { target: Float64Array; w: Window; s: number }[] = [];
  for (const t of whole.turned) {
    for (const { w, v } of part.windows) {
      const s = dot(t.rough, v);
      if (s >= WORTH_REFINING) starts.push({ target: t.full, w, s });
    }
  }
  starts.sort((a, b) => b.s - a.s);
  let best = 0;
  for (const { target, w: start } of starts.slice(0, 6)) {
    const score = (w: Window) => {
      const v = sample(part.print, w);
      return v ? dot(target, v) : 0;
    };
    let w = start;
    let s = score(w);
    for (let step = 0.06; step > 0.008; step /= 2) {
      for (let moved = true; moved; ) {
        moved = false;
        for (const [dx, dy, dw, dh] of EDGE_MOVES) {
          const next: Window = [w[0] + dx * step, w[1] + dy * step, w[2] + dw * step, w[3] + dh * step];
          if (next[0] < -1e-9 || next[1] < -1e-9 || next[2] < MIN_WINDOW || next[3] < MIN_WINDOW || next[0] + next[2] > 1 + 1e-9 || next[1] + next[3] > 1 + 1e-9) continue;
          const ns = score(next);
          if (ns > s + 1e-4) [w, s, moved] = [next, ns, true];
        }
      }
    }
    best = Math.max(best, s);
  }
  return best;
}

/** 0 to 1: how well the two photos line up as the same picture after cropping, framing, turning or mirroring. */
export function samePictureScore(a: PreparedPrint, b: PreparedPrint): number {
  return Math.max(bestWindow(a, b), bestWindow(b, a));
}
