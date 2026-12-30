// 95% intervals for eval/real-data/run.ts.

/** Chance of k or fewer successes in n tries. */
function binomialCdf(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  let logTerm = n * Math.log(1 - p);
  let sum = Math.exp(logTerm);
  for (let i = 1; i <= k; i++) {
    logTerm += Math.log((n - i + 1) / i) + Math.log(p / (1 - p));
    sum += Math.exp(logTerm);
  }
  return Math.min(1, sum);
}

/** Exact (Clopper-Pearson) 95% interval for k out of n. */
export function exactInterval(k: number, n: number): [number, number] {
  const solve = (tooLow: (p: number) => boolean) => {
    let [lo, hi] = [0, 1];
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (tooLow(mid)) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  return [k === 0 ? 0 : solve((p) => 1 - binomialCdf(k - 1, n, p) < 0.025), k === n ? 1 : solve((p) => binomialCdf(k, n, p) > 0.025)];
}

/**
 * 95% interval for a rate over groups of related results (six copies of one photo tend to fail together): draws whole
 * groups again, 10,000 times, with a fixed seed. Without any failure (or any hit) that would claim certainty, so then it is the
 * exact interval with every group counted once.
 */
export function groupedInterval(groups: { hits: number; of: number }[]): [number, number] {
  if (groups.every((g) => g.hits === g.of) || groups.every((g) => g.hits === 0)) return exactInterval(groups[0].hits ? groups.length : 0, groups.length);
  let s = 20261230;
  const next = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const rates = Array.from({ length: 10_000 }, () => {
    let [hits, of] = [0, 0];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[Math.floor(next() * groups.length)];
      hits += g.hits;
      of += g.of;
    }
    return hits / of;
  }).sort((a, b) => a - b);
  return [rates[249], rates[9749]];
}
