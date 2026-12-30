// The six simulated ways to disguise a reused photo. Strengths are drawn at random from fixed ranges, seeded by photo id,
// so every run makes the same copies. The ranges were written before the first score and do not depend on the checks.
import sharp, { type Sharp } from "sharp";

export const EDITS = ["crop", "resize", "heavy JPEG", "screenshot border", "tilt", "brightness"] as const;
export type Edit = (typeof EDITS)[number];

function rng(seed: string): () => number {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Size of the largest upright rectangle, in the photo's own shape, inside the photo after turning it. */
function insideTilt(w: number, h: number, degrees: number) {
  const a = (Math.abs(degrees) * Math.PI) / 180;
  const k = Math.min(w / (w * Math.cos(a) + h * Math.sin(a)), h / (w * Math.sin(a) + h * Math.cos(a)));
  return { width: Math.floor(w * k), height: Math.floor(h * k) };
}

const centre = (W: number, H: number, w: number, h: number) => ({ left: Math.floor((W - w) / 2), top: Math.floor((H - h) / 2), width: w, height: h });

export async function disguise(photo: Buffer, edit: Edit, id: string): Promise<{ bytes: Buffer; what: string }> {
  const r = rng(`${edit}/${id}`);
  const between = (a: number, b: number) => a + r() * (b - a);
  const { width: W, height: H } = await sharp(photo).metadata();
  const save = (img: Sharp, quality = 85) => img.jpeg({ quality }).toBuffer();

  switch (edit) {
    case "crop": {
      // 60 to 90% of the width and of the height is kept, anywhere in the photo.
      const [kw, kh, x, y] = [between(0.6, 0.9), between(0.6, 0.9), r(), r()];
      const [w, h] = [Math.round(W * kw), Math.round(H * kh)];
      const box = { left: Math.floor((W - w) * x), top: Math.floor((H - h) * y), width: w, height: h };
      return { bytes: await save(sharp(photo).extract(box)), what: `kept ${Math.round(kw * 100)}% of the width and ${Math.round(kh * 100)}% of the height` };
    }
    case "resize": {
      const side = Math.round(between(200, 640));
      return { bytes: await save(sharp(photo).resize(side, side, { fit: "inside" })), what: `longest side ${side} px` };
    }
    case "heavy JPEG": {
      const quality = Math.round(between(5, 20));
      return { bytes: await save(sharp(photo), quality), what: `JPEG quality ${quality}` };
    }
    case "screenshot border": {
      // A phone screenshot of the photo in a gallery app: 1080 x 2340, the photo fitted to the width, status bar and buttons.
      const [bg, ink] = [["#000", "#fff"], ["#fff", "#222"], ["#1c1c1e", "#ddd"]][Math.floor(r() * 3)];
      const shown = await sharp(photo).resize(1080, 1940, { fit: "inside" }).toBuffer({ resolveWithObject: true });
      const bars = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2340"><g fill="${ink}" font-family="Arial" font-size="40"><text x="60" y="70">10:4${Math.floor(r() * 10)}</text><rect x="940" y="42" width="70" height="32" rx="8"/><text x="60" y="170">&lt;  Photos</text>${[150, 410, 670, 930].map((x) => `<circle cx="${x}" cy="2230" r="26"/>`).join("")}</g></svg>`;
      const screen = sharp({ create: { width: 1080, height: 2340, channels: 3, background: bg } })
        .composite([{ input: Buffer.from(bars), left: 0, top: 0 }, { input: shown.data, left: Math.floor((1080 - shown.info.width) / 2), top: Math.floor((2340 - shown.info.height) / 2) }]);
      return { bytes: await save(screen), what: `phone screenshot on ${bg}` };
    }
    case "tilt": {
      const degrees = between(5, 15) * (r() < 0.5 ? -1 : 1);
      const background = ["#000", "#fff"][Math.floor(r() * 2)];
      const turned = await sharp(photo).rotate(degrees, { background }).toBuffer({ resolveWithObject: true });
      // Half show empty corners; the other half are cropped inside them, as a photo app does.
      const cropped = r() < 0.5;
      const inside = insideTilt(W, H, degrees);
      const img = cropped ? sharp(turned.data).extract(centre(turned.info.width, turned.info.height, inside.width, inside.height)) : sharp(turned.data);
      return { bytes: await save(img), what: `${degrees.toFixed(1)} degrees, ${cropped ? "corners cropped off" : `${background} corners`}` };
    }
    case "brightness": {
      const brightness = r() < 0.5 ? between(0.5, 0.75) : between(1.3, 1.7);
      return { bytes: await save(sharp(photo).modulate({ brightness })), what: `brightness x${brightness.toFixed(2)}` };
    }
  }
}
