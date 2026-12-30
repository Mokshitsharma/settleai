import { describe, expect, it } from "vitest";
import { PHOTOS } from "../../eval/real-data/photos";
import { exactInterval, groupedInterval } from "../../eval/real-data/stats";

describe("real-photo evaluation", () => {
  it("exact intervals match published values", () => {
    const near = ([lo, hi]: number[], [a, b]: number[]) => {
      expect(lo).toBeCloseTo(a, 3);
      expect(hi).toBeCloseTo(b, 3);
    };
    near(exactInterval(0, 10), [0, 0.3085]);
    near(exactInterval(5, 10), [0.1871, 0.8129]);
    near(exactInterval(50, 50), [0.9289, 1]);
    near(groupedInterval(Array.from({ length: 50 }, () => ({ hits: 6, of: 6 }))), [0.9289, 1]);
    const [lo, hi] = groupedInterval(Array.from({ length: 50 }, (_, i) => ({ hits: i % 2 ? 6 : 3, of: 6 })));
    expect(lo).toBeGreaterThan(0.65);
    expect(lo).toBeLessThan(0.75);
    expect(hi).toBeGreaterThan(0.75);
  });

  it("the halves are balanced, every photo has a source and an open licence, and no place is in both", () => {
    for (const split of ["dev", "final"]) for (const role of ["reused", "genuine"]) expect(PHOTOS.filter((p) => p.split === split && p.role === role)).toHaveLength(50);
    expect(new Set(PHOTOS.map((p) => p.sha256)).size).toBe(200);
    for (const p of PHOTOS) {
      expect(p.licence, p.id).toMatch(/CC BY(-SA)? \d|creativecommons\.org\/licenses\/by\//);
      expect(p.page && p.author, p.id).toBeTruthy();
    }
    const places = (split: string) => new Set(PHOTOS.filter((p) => p.split === split && p.place).map((p) => p.place));
    expect([...places("dev")].filter((x) => places("final").has(x))).toEqual([]);
  });
});
