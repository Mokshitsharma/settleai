// Finds a photo that was used before and then edited: cropped, framed, tilted, mirrored, turned, tinted, stretched, or shown
// inside a screenshot. The 64-bit hash in image.ts only survives saving again, resizing and small changes, so each photo also
// keeps a 64x64 grey copy with its shape, one more without the plain bars when it has any, and one with the empty corners of a
// tilted photo filled in.
// Two photos match when the whole of one lines up with a window of the other, in any of the eight ways to turn or mirror a
// picture and up to about 15 degrees askew. The search is a coarse grid of windows, then small steps from the best few; the
// final score compares fine detail, because two different streets share a bright sky and a dark ground but not their edges.
import sharp, { type Region, type Sharp } from "sharp";

const SIDE = 64;
/** Prints saved before the 64x64 ones: one 32x32 copy, shape unknown. Still compared, but not for tilts. */
const OLD_SIDE = 32;
const COARSE = 8; // points per side for the first look at every window
const FINE = 16; // while moving a window into place
const DETAIL = 32; // for the final score
/** Windows below this in the first look are not worth refining; real copies score well above it. */
const WORTH_REFINING = 0.7;
/** Smallest share of a side that must be left: below this, too little of the picture remains to claim it is the same one. */
const MIN_WINDOW = 0.5;
/**
 * Detail score from which two photos count as the same picture. Set on the development half of eval/real-data (every one of
 * 300 disguised copies scored 0.77 or more) and on other real photos: 11,040 pairs of different subjects (highest 0.63) and
 * 799 pairs of different photos of one place (highest 0.76, two alike carvings in the same framing, then 0.70).
 */
export const SAME_PICTURE = 0.74;
/** Pictures with less contrast than this (grey levels) have nothing to compare. */
const MIN_CONTRAST = 6;
/** The same for fine detail, where values are much smaller. */
const MIN_DETAIL = 1.5;
const MAX_TILT = (18 * Math.PI) / 180;

/** Centre, size (shares of the picture's sides) and tilt in radians. */
type Window = [cx: number, cy: number, w: number, h: number, tilt: number];

interface Level {
  side: number;
  px: Float32Array;
}
interface Picture {
  aspect: number; // width / height
  tilts: boolean;
  levels: [Level, Level, Level]; // for the final score, for moving, for the first look
  detail: Level;
}

/** The part of a picture inside plain bars or a screenshot's empty screen. Null when there are none. */
async function insideBars(img: Sharp): Promise<Region | null> {
  const { data, info } = await img.clone().resize(400, 400, { fit: "inside", withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h } = info;
  // The bar colour is the most common one along the four edges.
  const count = new Map<number, number>();
  const edge = [...Array.from({ length: w }, (_, x) => [x, (h - 1) * w + x]).flat(), ...Array.from({ length: h }, (_, y) => [y * w, y * w + w - 1]).flat()];
  for (const i of edge) count.set(data[i] >> 3, (count.get(data[i] >> 3) ?? 0) + 1);
  const bar = [...count].sort((a, b) => b[1] - a[1])[0][0] * 8 + 4;
  const plain = (i: number) => Math.abs(data[i] - bar) <= 12;
  /** Longest run of lines that are not mostly bar. Buttons and a clock leave most of a line plain. */
  const run = (lines: number, length: number, at: (line: number, k: number) => number): [number, number] => {
    let [best, start]: [[number, number], number] = [[0, 0], 0];
    for (let l = 0; l <= lines; l++) {
      let n = 0;
      if (l < lines) for (let k = 0; k < length; k++) if (plain(at(l, k))) n++;
      if (l === lines || n > 0.8 * length) {
        if (l - start > best[1] - best[0]) best = [start, l];
        start = l + 1;
      }
    }
    return best;
  };
  const [top, bottom] = run(h, w, (y, x) => y * w + x);
  if (bottom - top < 16) return null;
  const [left, right] = run(w, bottom - top, (x, k) => (top + k) * w + x);
  if (right - left < 16 || (right - left) * (bottom - top) > 0.96 * w * h) return null;
  return { left, top, width: right - left, height: bottom - top };
}

/**
 * A tilted photo shows an empty wedge in every corner, all in one shade. Fills them with the shades next to them: black or
 * white wedges are far stronger than the picture beside them and would decide the detail score. Null when there are none.
 */
export function fillEmptyCorners(data: Uint8Array, w: number, h: number): Uint8Array | null {
  const TOLERANCE = 12; // grey levels, for JPEG noise
  const SPREAD = Math.max(2, Math.round(Math.max(w, h) / 200)); // the edge of a wedge is blurred
  const corners = [0, w - 1, (h - 1) * w, h * w - 1];
  const shades = corners.map((c) => data[c]);
  if (Math.max(...shades) - Math.min(...shades) > 2 * TOLERANCE) return null;
  const empty = new Uint8Array(w * h);
  let count = 0;
  for (const corner of corners) {
    const shade = data[corner];
    const before = count;
    const joined = empty[corner] === 1; // two wedges may meet
    const stack = [corner];
    while (stack.length) {
      const i = stack.pop()!;
      if (empty[i] || Math.abs(data[i] - shade) > TOLERANCE) continue;
      empty[i] = 1;
      count++;
      const x = i % w;
      if (x > 0) stack.push(i - 1);
      if (x < w - 1) stack.push(i + 1);
      if (i >= w) stack.push(i - w);
      if (i < (h - 1) * w) stack.push(i + w);
    }
    if (!joined && count - before < 0.001 * w * h) return null;
  }
  if (count > 0.6 * w * h) return null; // a screenshot's empty screen, see insideBars

  // Halve the picture until every place has a known shade, then go back up and fill the gaps from the smaller copy.
  let level = { w, h, v: Float32Array.from(data), known: Float32Array.from(grow(empty, w, h, SPREAD), (e) => 1 - e) };
  const levels = [level];
  while (level.known.some((k) => k === 0) && (level.w > 1 || level.h > 1)) {
    const next = { w: Math.ceil(level.w / 2), h: Math.ceil(level.h / 2), v: new Float32Array(), known: new Float32Array() };
    next.v = new Float32Array(next.w * next.h);
    next.known = new Float32Array(next.w * next.h);
    for (let y = 0; y < level.h; y++) for (let x = 0; x < level.w; x++) {
      const [from, to] = [y * level.w + x, (y >> 1) * next.w + (x >> 1)];
      next.v[to] += level.v[from] * level.known[from];
      next.known[to] += level.known[from];
    }
    for (let i = 0; i < next.v.length; i++) if (next.known[i]) [next.v[i], next.known[i]] = [next.v[i] / next.known[i], 1];
    levels.push(next);
    level = next;
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const [big, small] = [levels[l], levels[l + 1]];
    for (let y = 0; y < big.h; y++) for (let x = 0; x < big.w; x++) {
      const i = y * big.w + x;
      if (big.known[i]) continue;
      // Between the four nearest places of the smaller copy.
      const [sx, sy] = [Math.max(0, Math.min(small.w - 1, x / 2 - 0.25)), Math.max(0, Math.min(small.h - 1, y / 2 - 0.25))];
      const [x0, y0] = [Math.floor(sx), Math.floor(sy)];
      const [x1, y1] = [Math.min(small.w - 1, x0 + 1), Math.min(small.h - 1, y0 + 1)];
      const [fx, fy] = [sx - x0, sy - y0];
      const at = (xx: number, yy: number) => small.v[yy * small.w + xx];
      big.v[i] = (at(x0, y0) * (1 - fx) + at(x1, y0) * fx) * (1 - fy) + (at(x0, y1) * (1 - fx) + at(x1, y1) * fx) * fy;
    }
  }
  return Uint8Array.from(levels[0].v, Math.round);
}

/** The marked area, wider by r pixels on every side. */
function grow(marked: Uint8Array, w: number, h: number, r: number): Uint8Array {
  const pass = (src: Uint8Array, step: number, length: number, other: number, lines: number) => {
    const out = new Uint8Array(src.length);
    for (let l = 0; l < lines; l++) {
      let last = -Infinity;
      for (let k = 0; k < length; k++) { if (src[l * other + k * step]) last = k; if (k - last <= r) out[l * other + k * step] = 1; }
      last = Infinity;
      for (let k = length - 1; k >= 0; k--) { if (src[l * other + k * step]) last = k; if (last - k <= r) out[l * other + k * step] = 1; }
    }
    return out;
  };
  return pass(pass(marked, 1, w, w, h), w, h, 1, w);
}

/** Grey copies of the upright photo: "2|shape|pixels", and the same again with empty corners filled and for the part inside plain bars. */
export async function fingerprint(bytes: Uint8Array): Promise<string> {
  const grey = await sharp(bytes, { limitInputPixels: 50_000_000 }).rotate().flatten({ background: "#fff" }).grayscale().resize(800, 800, { fit: "inside", withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  const { width, height } = grey.info;
  const img = sharp(grey.data, { raw: { width, height, channels: 1 } }).toColorspace("b-w");
  const print = async (s: Sharp, w: number, h: number) => `${(w / h).toFixed(4)}|${(await s.resize(SIDE, SIDE, { fit: "fill" }).raw().toBuffer()).toString("base64")}`;
  const parts = [await print(img.clone(), width, height)];
  const small = await img.clone().resize(400, 400, { fit: "inside", withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
  const raw = { width: small.info.width, height: small.info.height, channels: 1 as const };
  const filled = fillEmptyCorners(small.data, raw.width, raw.height);
  if (filled) parts.push(await print(sharp(filled, { raw }).toColorspace("b-w"), width, height));
  const inner = await insideBars(img);
  if (inner) {
    const k = Math.max(width, height, 400) / 400;
    const left = Math.min(width - 2, Math.ceil(inner.left * k));
    const top = Math.min(height - 2, Math.ceil(inner.top * k));
    const box = { left, top, width: Math.max(1, Math.min(width - left, Math.floor(inner.width * k))), height: Math.max(1, Math.min(height - top, Math.floor(inner.height * k))) };
    parts.push(await print(img.clone().extract(box), box.width, box.height));
  }
  return ["2", ...parts].join("|");
}

function halve({ side, px }: Level): Level {
  const n = side / 2;
  return { side: n, px: Float32Array.from({ length: n * n }, (_, i) => {
    const k = Math.floor(i / n) * 2 * side + (i % n) * 2;
    return (px[k] + px[k + 1] + px[k + side] + px[k + side + 1]) / 4;
  }) };
}

/** What is left after taking away the soft shades: edges, windows, lettering. */
function detailOf({ side, px }: Level): Level {
  const R = side / 16;
  const blur = (src: Float32Array, step: number, other: number) => {
    const out = new Float32Array(src.length);
    for (let a = 0; a < side; a++) for (let b = 0; b < side; b++) {
      let [s, n] = [0, 0];
      for (let d = -R; d <= R; d++) if (b + d >= 0 && b + d < side) { s += src[a * other + (b + d) * step]; n++; }
      out[a * other + b * step] = s / n;
    }
    return out;
  };
  const soft = blur(blur(px, 1, side), side, 1);
  return { side, px: px.map((v, i) => v - soft[i]) };
}

function toPicture(aspect: number, data: Uint8Array, side: number, tilts: boolean): Picture {
  const base = { side, px: Float32Array.from(data) };
  const half = halve(base);
  return { aspect, tilts, levels: side === SIDE ? [base, half, halve(half)] : [base, base, half], detail: detailOf(base) };
}

function decode(print: string): Picture[] {
  if (!print.startsWith("2|")) {
    const d = Buffer.from(print, "base64");
    return d.length === OLD_SIDE * OLD_SIDE ? [toPicture(1, d, OLD_SIDE, false)] : [];
  }
  const f = print.split("|").slice(1);
  const out: Picture[] = [];
  for (let i = 0; i + 1 < f.length; i += 2) {
    const d = Buffer.from(f[i + 1], "base64");
    const aspect = Number(f[i]);
    if (d.length === SIDE * SIDE && aspect > 0) out.push(toPicture(aspect, d, SIDE, true));
  }
  return out;
}

/** A window of the picture read at n x n places, with mean 0 and length 1. Null when it is nearly flat. */
function sample({ side, px }: Level, aspect: number, [cx, cy, w, h, tilt]: Window, n: number, minContrast: number): Float64Array | null {
  const out = new Float64Array(n * n);
  const [cos, sin] = [Math.cos(tilt), Math.sin(tilt)];
  let sum = 0;
  for (let j = 0; j < n; j++) {
    const v = ((j + 0.5) / n - 0.5) * h;
    for (let i = 0; i < n; i++) {
      const u = ((i + 0.5) / n - 0.5) * w * aspect;
      const x = Math.min(side - 1, Math.max(0, (cx + (u * cos - v * sin) / aspect) * side - 0.5));
      const y = Math.min(side - 1, Math.max(0, (cy + u * sin + v * cos) * side - 0.5));
      const x0 = Math.min(side - 2, Math.floor(x));
      const y0 = Math.min(side - 2, Math.floor(y));
      const [fx, fy, k] = [x - x0, y - y0, y0 * side + x0];
      const value = (px[k] * (1 - fx) + px[k + 1] * fx) * (1 - fy) + (px[k + side] * (1 - fx) + px[k + side + 1] * fx) * fy;
      out[j * n + i] = value;
      sum += value;
    }
  }
  const mean = sum / out.length;
  let sq = 0;
  for (let i = 0; i < out.length; i++) sq += (out[i] -= mean) ** 2;
  if (Math.sqrt(sq / out.length) < minContrast) return null;
  const len = Math.sqrt(sq);
  for (let i = 0; i < out.length; i++) out[i] /= len;
  return out;
}

const dot = (a: Float64Array, b: Float64Array) => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
};

/** The same as dot(target, sample(window)), in one pass and without making a grid: moving a window calls this most. */
function agreement(target: Float64Array, { side, px }: Level, aspect: number, [cx, cy, w, h, tilt]: Window, n: number, minContrast: number): number {
  const [cos, sin] = [Math.cos(tilt), Math.sin(tilt)];
  const [ux, uy] = [((w * cos) / n) * side, ((w * aspect * sin) / n) * side]; // one step to the right
  const [vx, vy] = [((-h * sin) / aspect / n) * side, ((h * cos) / n) * side]; // one step down
  const [ox, oy] = [cx * side - 0.5 - ((n - 1) / 2) * (ux + vx), cy * side - 0.5 - ((n - 1) / 2) * (uy + vy)];
  const [last, before] = [side - 1, side - 2];
  let [sum, squares, product] = [0, 0, 0];
  for (let j = 0, k = 0; j < n; j++) {
    for (let i = 0; i < n; i++, k++) {
      let x = ox + i * ux + j * vx;
      let y = oy + i * uy + j * vy;
      x = x < 0 ? 0 : x > last ? last : x;
      y = y < 0 ? 0 : y > last ? last : y;
      const x0 = x >= before ? before : x | 0;
      const y0 = y >= before ? before : y | 0;
      const fx = x - x0;
      const fy = y - y0;
      const p = y0 * side + x0;
      const value = (px[p] * (1 - fx) + px[p + 1] * fx) * (1 - fy) + (px[p + side] * (1 - fx) + px[p + side + 1] * fx) * fy;
      sum += value;
      squares += value * value;
      product += value * target[k];
    }
  }
  const spread = squares - (sum * sum) / (n * n);
  return spread < minContrast * minContrast * n * n ? 0 : product / Math.sqrt(spread);
}

const FULL: Window = [0.5, 0.5, 1, 1, 0];

/** The eight ways to turn or mirror an n x n grid of samples. */
const turnsOf = (n: number) => {
  const m = n - 1;
  const maps: ((x: number, y: number) => [number, number])[] = [
    (x, y) => [x, y], (x, y) => [m - x, y], (x, y) => [x, m - y], (x, y) => [m - x, m - y],
    (x, y) => [y, x], (x, y) => [m - y, x], (x, y) => [y, m - x], (x, y) => [m - y, m - x],
  ];
  return maps.map((f) => Int32Array.from({ length: n * n }, (_, i) => {
    const [x, y] = f(i % n, Math.floor(i / n));
    return y * n + x;
  }));
};
const TURNS = new Map([COARSE, FINE, DETAIL].map((n) => [n * n, turnsOf(n)]));
const allTurns = [0, 1, 2, 3, 4, 5, 6, 7];
const turn = (v: Float64Array, t: number) => Float64Array.from(TURNS.get(v.length)![t], (i) => v[i]);

const SPANS: [number, number][] = [[0.5, 1], ...[0.85, 0.7].flatMap((s) => [s / 2, 0.5, 1 - s / 2].map((c): [number, number] => [c, s]))];
const UPRIGHT: Window[] = SPANS.flatMap(([x, w]) => SPANS.map(([y, h]): Window => [x, y, w, h, 0]));
const TILTS = [-15, -10, -5, 5, 10, 15].map((d) => (d * Math.PI) / 180);

interface PreparedPicture {
  picture: Picture;
  whole: { rough: Float64Array; fine: Float64Array; detail: Float64Array | null }[]; // per turn
  upright: { w: Window; v: Float64Array }[];
}
export type PreparedPrint = PreparedPicture[];

/** The part of the work that needs only one photo, so a new photo is prepared once and compared with many. */
export function preparePrint(fingerprint: string | null | undefined): PreparedPrint | null {
  const pictures = fingerprint ? decode(fingerprint) : [];
  if (!pictures.length) return null;
  return pictures.map((picture) => {
    const [, mid, low] = picture.levels;
    const [rough, fine] = [sample(low, picture.aspect, FULL, COARSE, MIN_CONTRAST), sample(mid, picture.aspect, FULL, FINE, MIN_CONTRAST)];
    const detail = sample(picture.detail, picture.aspect, FULL, DETAIL, MIN_DETAIL);
    const whole = rough && fine ? allTurns.map((t) => ({ rough: turn(rough, t), fine: turn(fine, t), detail: detail && turn(detail, t) })) : [];
    const upright = UPRIGHT.flatMap((w) => {
      const v = sample(low, picture.aspect, w, COARSE, MIN_CONTRAST);
      return v ? [{ w, v }] : [];
    });
    return { picture, whole, upright };
  });
}

/** Tilted windows of `part` with the shape of `aspect`: centred, in a few sizes. */
function tiltedWindows(part: Picture, aspect: number): Window[] {
  const out: Window[] = [];
  for (const tilt of TILTS) {
    // Largest window of this shape that fits when tilted, in shares of the picture's sides.
    const [c, s] = [Math.cos(tilt), Math.abs(Math.sin(tilt))];
    const h = Math.min(part.aspect / (aspect * c + s), 1 / (aspect * s + c));
    for (const k of [1, 0.88]) out.push([0.5, 0.5, (k * h * aspect) / part.aspect, k * h, tilt]);
  }
  return out.filter((w) => w[2] >= MIN_WINDOW && w[3] >= MIN_WINDOW);
}

const inside = ([cx, cy, w, h, tilt]: Window, aspect: number) => {
  const [c, s] = [Math.cos(tilt), Math.abs(Math.sin(tilt))];
  const [hw, hh] = [(w * c + (h * s) / aspect) / 2, (w * aspect * s + h * c) / 2];
  const e = 0.012;
  return w >= MIN_WINDOW && h >= MIN_WINDOW && Math.abs(tilt) <= MAX_TILT && cx - hw >= -e && cx + hw <= 1 + e && cy - hh >= -e && cy + hh <= 1 + e;
};

/** Moves one edge, the whole window, its size or its tilt. */
const MOVES: Window[] = [
  [0.5, 0, 1, 0, 0], [0.5, 0, -1, 0, 0], [-0.5, 0, 1, 0, 0], [-0.5, 0, -1, 0, 0],
  [0, 0.5, 0, 1, 0], [0, 0.5, 0, -1, 0], [0, -0.5, 0, 1, 0], [0, -0.5, 0, -1, 0],
  [1, 0, 0, 0, 0], [-1, 0, 0, 0, 0], [0, 1, 0, 0, 0], [0, -1, 0, 0, 0],
  [0, 0, 1, 1, 0], [0, 0, -1, -1, 0],
];
const TILT_MOVES: Window[] = [[0, 0, 0, 0, 1], [0, 0, 0, 0, -1]];

/** Moves a window to a better place in ever smaller steps. Each step has a score below which going on is pointless. */
function climb(from: Window, aspect: number, moves: Window[], steps: [size: number, needed: number][], score: (w: Window) => number): [Window, number] {
  let [w, s] = [from, score(from)];
  for (const [size, needed] of steps) {
    for (let moved = true; moved; ) {
      moved = false;
      for (const m of moves) {
        const next: Window = [w[0] + m[0] * size, w[1] + m[1] * size, w[2] + m[2] * size, w[3] + m[3] * size, w[4] + m[4] * size];
        if (!inside(next, aspect)) continue;
        const ns = score(next);
        if (ns > s + 1e-3) [w, s, moved] = [next, ns, true];
      }
    }
    if (s < needed) return [w, 0];
  }
  return [w, s];
}

/** Best detail score between the whole of `whole`, in any turn, and any window of `part`. */
function bestWindow(whole: PreparedPicture, part: PreparedPicture): number {
  const { aspect, levels, detail, tilts } = part.picture;
  const starts: { t: number; w: Window; s: number }[] = [];
  const look = (t: number, w: Window, v: Float64Array) => {
    const s = dot(whole.whole[t].rough, v);
    if (s >= WORTH_REFINING) starts.push({ t, w, s });
  };
  const canTilt = tilts && whole.picture.tilts;
  whole.whole.forEach((_, t) => part.upright.forEach(({ w, v }) => look(t, w, v)));
  if (canTilt && whole.whole.length) {
    for (const sideways of [false, true]) {
      for (const w of tiltedWindows(part.picture, sideways ? 1 / whole.picture.aspect : whole.picture.aspect)) {
        const v = sample(levels[2], aspect, w, COARSE, MIN_CONTRAST);
        if (v) for (let t = sideways ? 4 : 0; t < (sideways ? 8 : 4); t++) look(t, w, v);
      }
    }
  }
  starts.sort((a, b) => b.s - a.s);
  let best = 0;
  const moves = canTilt ? [...MOVES, ...TILT_MOVES] : MOVES;
  for (const { t, w: start } of starts.slice(0, 6)) {
    const target = whole.whole[t];
    if (!target.detail) continue;
    const [w, raw] = climb(start, aspect, moves, [[0.06, 0.8], [0.03, 0.85], [0.015, 0.88]], (x) => agreement(target.fine, levels[1], aspect, x, FINE, MIN_CONTRAST));
    if (!raw) continue;
    const [, s] = climb(w, aspect, moves, [[0.015, 0.35], [0.0075, 0.5], [0.004, 0]], (x) => agreement(target.detail!, detail, aspect, x, DETAIL, MIN_DETAIL));
    best = Math.max(best, s);
  }
  return best;
}

/** 0 to 1: how well the two photos line up as the same picture after cropping, framing, tilting, turning or mirroring. */
export function samePictureScore(a: PreparedPrint, b: PreparedPrint): number {
  let best = 0;
  for (const x of a) for (const y of b) best = Math.max(best, bestWindow(x, y), bestWindow(y, x));
  return best;
}
