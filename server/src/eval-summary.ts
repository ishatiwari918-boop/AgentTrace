export type ScoreEntry = { score: number; passed: boolean; reason?: string };

export type ResultRow = {
  item_key: string;
  scores: Record<string, ScoreEntry>;
  latency_ms: number | null;
  cost_usd: number | null;
  error: string | null;
};

export type Summary = {
  items_expected: number;
  items_completed: number;
  items_missing: number;
  items_errored: number;
  pass_rate: number | null;
  scorers: Record<string, { mean: number; pass_rate: number; count: number }>;
  latency_ms: { avg: number | null; p50: number | null; p95: number | null };
  cost_usd: number;
};

const round = (v: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
export function itemPassed(r: ResultRow): boolean {
  const entries = Object.values(r.scores ?? {});
  return !r.error && entries.length > 0 && entries.every((s) => s.passed);
}

export function summarize(results: ResultRow[], itemsExpected: number): Summary {
  let errored = 0;
  let passedItems = 0;
  let cost = 0;
  const latencies: number[] = [];
  const perScorer = new Map<string, { sum: number; passed: number; count: number }>();

  for (const r of results) {
    if (r.error) errored++;
    if (r.latency_ms !== null) latencies.push(r.latency_ms);
    if (r.cost_usd !== null) cost += r.cost_usd;

    const entries = Object.entries(r.scores ?? {});
    for (const [name, s] of entries) {
      const agg = perScorer.get(name) ?? { sum: 0, passed: 0, count: 0 };
      agg.sum += s.score;
      agg.count++;
      if (s.passed) agg.passed++;
      perScorer.set(name, agg);
    }
        if (itemPassed(r)) passedItems++;
  }

  latencies.sort((a, b) => a - b);

  const scorers: Summary["scorers"] = {};
  for (const [name, a] of [...perScorer.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    scorers[name] = {
      mean: round(a.sum / a.count, 4),
      pass_rate: round(a.passed / a.count, 4),
      count: a.count,
    };
  }

  const avg = latencies.length > 0 ? latencies.reduce((s, v) => s + v, 0) / latencies.length : null;
  const pct = (q: number): number | null => {
    const v = percentile(latencies, q);
    return v === null ? null : round(v, 1);
  };

  return {
    items_expected: itemsExpected,
    items_completed: results.length,
    items_missing: Math.max(0, itemsExpected - results.length),
    items_errored: errored,
    pass_rate: itemsExpected > 0 ? round(passedItems / itemsExpected, 4) : null,
    scorers,
    latency_ms: { avg: avg === null ? null : round(avg, 1), p50: pct(0.5), p95: pct(0.95) },
    cost_usd: round(cost, 6),
  };
}