import { Router } from "express";
import { pool } from "./db";
import { apiKeyAuth } from "./auth";
import { parseId, safe } from "./projects";
import { compareRuns, type Thresholds } from "./eval-compare";
import type { ResultRow, Summary } from "./eval-summary";

const router = Router();
router.use("/v1/eval", apiKeyAuth);

// Returns the number, undefined when not given, or a text error message.
function readNumber(raw: unknown, name: string, min: number, max: number, integer = false): number | undefined | string {
  if (raw === undefined || raw === "") return undefined;
  const n = typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    return `${name} must be a ${integer ? "whole " : ""}number from ${min} to ${max}`;
  }
  return n;
}

async function loadResults(runId: number): Promise<ResultRow[]> {
  const { rows } = await pool.query(
    "SELECT item_key, scores, latency_ms, cost_usd, error FROM eval_results WHERE run_id = $1",
    [runId]
  );
  return rows.map((r: any) => ({
    item_key: r.item_key,
    scores: r.scores,
    latency_ms: r.latency_ms,
    cost_usd: r.cost_usd === null ? null : Number(r.cost_usd),
    error: r.error,
  }));
}

router.get(
  "/v1/eval/compare",
  safe(async (req, res) => {
    const baseId = parseId(typeof req.query.base === "string" ? req.query.base : undefined);
    const headId = parseId(typeof req.query.head === "string" ? req.query.head : undefined);
    if (baseId === null || headId === null) {
      res.status(400).json({ error: "base and head must be run ids, e.g. ?base=1&head=2" });
      return;
    }

    const overrides: Partial<Thresholds> = {};
    const checks: [keyof Thresholds, number | undefined | string][] = [
      ["max_pass_rate_drop", readNumber(req.query.max_pass_rate_drop, "max_pass_rate_drop", 0, 1)],
      ["max_scorer_mean_drop", readNumber(req.query.max_scorer_mean_drop, "max_scorer_mean_drop", 0, 1)],
      ["max_regressions", readNumber(req.query.max_regressions, "max_regressions", 0, 100000, true)],
      ["max_latency_increase_pct", readNumber(req.query.max_latency_increase_pct, "max_latency_increase_pct", 0, 100000)],
      ["max_cost_increase_pct", readNumber(req.query.max_cost_increase_pct, "max_cost_increase_pct", 0, 100000)],
    ];
    for (const [name, v] of checks) {
      if (typeof v === "string") {
        res.status(400).json({ error: v });
        return;
      }
      if (v !== undefined) overrides[name] = v;
    }

    const { rows } = await pool.query(
      `SELECT r.id, r.dataset_id, d.name AS dataset, r.label, r.status, r.summary
         FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
        WHERE r.project_id = $1 AND r.id = ANY($2::bigint[])`,
      [res.locals.projectId, [baseId, headId]]
    );
    const base = rows.find((r: any) => Number(r.id) === baseId);
    const head = rows.find((r: any) => Number(r.id) === headId);
    if (!base || !head) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    for (const r of [base, head]) {
      if (r.status !== "finished") {
        res.status(409).json({ error: `Run ${Number(r.id)} is not finished yet` });
        return;
      }
    }
    if (String(base.dataset_id) !== String(head.dataset_id)) {
      res.status(400).json({ error: "Both runs must use the same dataset" });
      return;
    }

    const comparison = compareRuns(
      { summary: base.summary as Summary, results: await loadResults(baseId) },
      { summary: head.summary as Summary, results: await loadResults(headId) },
      overrides
    );
    res.json({
      dataset: base.dataset,
      base: { id: baseId, label: base.label },
      head: { id: headId, label: head.label },
      ...comparison,
    });
  })
);

export default router;