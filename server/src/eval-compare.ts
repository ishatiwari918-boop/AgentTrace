import { itemPassed, type ResultRow, type Summary } from "./eval-summary";

export type Thresholds = {
  max_pass_rate_drop: number; // 0.05 = 5 percentage points
  max_scorer_mean_drop: number; // 0.1 on the 0..1 scale
  max_regressions?: number; // optional: how many items may go from pass to fail
  max_latency_increase_pct?: number; // optional: p95 latency, in percent
  max_cost_increase_pct?: number; // optional: total cost, in percent
};

export const DEFAULT_THRESHOLDS: Thresholds = {
  max_pass_rate_drop: 0.05,
  max_scorer_mean_drop: 0.1,
};

export type RunData = { summary: Summary; results: ResultRow[] };

export type Regression = {
  key: string;
  head_missing: boolean;
  head_error: string | null;
  failed_scorers: { scorer: string; score: number; reason: string | null }[];
};

export type Comparison = {
  verdict: "pass" | "fail";
  reasons: string[];
  thresholds: Thresholds;
  items: { total: number; regressed: number; improved: number; unchanged_pass: number; unchanged_fail: number };
  regressions: Regression[];
  improvements: { key: string }[];
  pass_rate: { base: number | null; head: number | null; delta: number | null };
  scorers: Record<string, { base: number | null; head: number | null; delta: number | null }>;
  latency_p95_ms: { base: number | null; head: number | null; change_pct: number | null };
  cost_usd: { base: number; head: number; change_pct: number | null };
};

const EPS = 1e-9;
const MAX_LISTED = 100;

const round = (v: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
};

const pctChange = (base: number | null, head: number | null): number | null =>
  base === null || head === null || base === 0 ? null : round(((head - base) / base) * 100, 1);

const asPercent = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);

function failedScorers(r: ResultRow): Regression["failed_scorers"] {
  return Object.entries(r.scores ?? {})
    .filter(([, s]) => !s.passed)
    .map(([scorer, s]) => ({ scorer, score: s.score, reason: s.reason ?? null }));
}

export function compareRuns(base: RunData, head: RunData, overrides: Partial<Thresholds> = {}): Comparison {
  const t: Thresholds = { ...DEFAULT_THRESHOLDS, ...overrides };
  const baseBy = new Map(base.results.map((r) => [r.item_key, r]));
  const headBy = new Map(head.results.map((r) => [r.item_key, r]));
  const keys = [...new Set([...baseBy.keys(), ...headBy.keys()])].sort();

  const items = { total: keys.length, regressed: 0, improved: 0, unchanged_pass: 0, unchanged_fail: 0 };
  const regressions: Regression[] = [];
  const improvements: { key: string }[] = [];

  for (const key of keys) {
    const b = baseBy.get(key);
    const h = headBy.get(key);
    const basePassed = b !== undefined && itemPassed(b);
    const headPassed = h !== undefined && itemPassed(h); // a missing result counts as a failure
    if (basePassed && !headPassed) {
      items.regressed++;
      if (regressions.length < MAX_LISTED) {
        regressions.push({
          key,
          head_missing: h === undefined,
          head_error: h?.error ?? null,
          failed_scorers: h ? failedScorers(h) : [],
        });
      }
    } else if (!basePassed && headPassed) {
      items.improved++;
      if (improvements.length < MAX_LISTED) improvements.push({ key });
    } else if (basePassed) {
      items.unchanged_pass++;
    } else {
      items.unchanged_fail++;
    }
  }

  const reasons: string[] = [];

  const bp = base.summary.pass_rate;
  const hp = head.summary.pass_rate;
  const passDelta = bp === null || hp === null ? null : round(hp - bp, 4);
  if (passDelta !== null && -passDelta > t.max_pass_rate_drop + EPS) {
    reasons.push(
      `pass rate dropped from ${asPercent(bp)} to ${asPercent(hp)} (limit ${(t.max_pass_rate_drop * 100).toFixed(1)} points)`
    );
  }

  const scorers: Comparison["scorers"] = {};
  const scorerNames = [...new Set([...Object.keys(base.summary.scorers), ...Object.keys(head.summary.scorers)])].sort();
  for (const name of scorerNames) {
    const b = base.summary.scorers[name]?.mean ?? null;
    const h = head.summary.scorers[name]?.mean ?? null;
    const delta = b === null || h === null ? null : round(h - b, 4);
    scorers[name] = { base: b, head: h, delta };
    if (b !== null && h === null) {
      reasons.push(`scorer '${name}' ran in the base run but not in the head run`);
    } else if (delta !== null && -delta > t.max_scorer_mean_drop + EPS) {
      reasons.push(`scorer '${name}' mean dropped from ${b!.toFixed(2)} to ${h!.toFixed(2)} (limit ${t.max_scorer_mean_drop})`);
    }
  }

  if (t.max_regressions !== undefined && items.regressed > t.max_regressions) {
    reasons.push(`${items.regressed} items regressed (limit ${t.max_regressions})`);
  }

  const latencyChange = pctChange(base.summary.latency_ms.p95, head.summary.latency_ms.p95);
  if (t.max_latency_increase_pct !== undefined && latencyChange !== null && latencyChange > t.max_latency_increase_pct + EPS) {
    reasons.push(`p95 latency rose ${latencyChange}% (limit ${t.max_latency_increase_pct}%)`);
  }

  const costChange = pctChange(base.summary.cost_usd, head.summary.cost_usd);
  if (t.max_cost_increase_pct !== undefined && costChange !== null && costChange > t.max_cost_increase_pct + EPS) {
    reasons.push(`cost rose ${costChange}% (limit ${t.max_cost_increase_pct}%)`);
  }

  return {
    verdict: reasons.length === 0 ? "pass" : "fail",
    reasons,
    thresholds: t,
    items,
    regressions,
    improvements,
    pass_rate: { base: bp, head: hp, delta: passDelta },
    scorers,
    latency_p95_ms: { base: base.summary.latency_ms.p95, head: head.summary.latency_ms.p95, change_pct: latencyChange },
    cost_usd: { base: base.summary.cost_usd, head: head.summary.cost_usd, change_pct: costChange },
  };
}