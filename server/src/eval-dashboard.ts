import { Router } from "express";
import type { Request, Response } from "express";
import { pool } from "./db";
import { requireUser } from "./userauth";
import { ownsProject, parseId, safe } from "./projects";
import { compareRuns, type Thresholds } from "./eval-compare";
import type { ResultRow, Summary } from "./eval-summary";

// Read-only eval endpoints for the dashboard. They use the login token and check that
// the project belongs to the user. The SDK and CI gate use /v1/eval/* with an API key.
const router = Router();
router.use("/v1/projects/:id/eval", requireUser);

async function projectOr404(req: Request, res: Response): Promise<number | null> {
  const projectId = parseId(req.params.id as string | undefined);
  if (projectId === null || !(await ownsProject(res.locals.userId, projectId))) {
    res.status(404).json({ error: "Project not found" });
    return null;
  }
  return projectId;
}

const describeRun = (r: any) => ({
  id: Number(r.id),
  dataset: r.dataset,
  label: r.label,
  status: r.status,
  config: r.config,
  summary: r.summary,
  started_at: r.started_at,
  finished_at: r.finished_at,
});

router.get(
  "/v1/projects/:id/eval/runs",
  safe(async (req, res) => {
    const projectId = await projectOr404(req, res);
    if (projectId === null) return;

    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "limit must be a whole number from 1 to 100" });
      return;
    }
    const { rows } = await pool.query(
      `SELECT r.id, d.name AS dataset, r.label, r.status, r.config, r.summary, r.started_at, r.finished_at
         FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
        WHERE r.project_id = $1
        ORDER BY r.id DESC LIMIT $2`,
      [projectId, limit]
    );
    res.json({ runs: rows.map(describeRun) });
  })
);

router.get(
  "/v1/projects/:id/eval/runs/:runId",
  safe(async (req, res) => {
    const projectId = await projectOr404(req, res);
    if (projectId === null) return;

    const runId = parseId(req.params.runId as string | undefined);
    if (runId === null) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    const run = await pool.query(
      `SELECT r.id, d.name AS dataset, r.label, r.status, r.config, r.summary, r.started_at, r.finished_at
         FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
        WHERE r.id = $1 AND r.project_id = $2`,
      [runId, projectId]
    );
    if (run.rows.length === 0) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    const { rows } = await pool.query(
      `SELECT item_key AS key, output, scores, trace_id, latency_ms, cost_usd, error
         FROM eval_results WHERE run_id = $1 ORDER BY id LIMIT 5000`,
      [runId]
    );
    res.json({
      run: describeRun(run.rows[0]),
      results: rows.map((r: any) => ({ ...r, cost_usd: r.cost_usd === null ? null : Number(r.cost_usd) })),
    });
  })
);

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
  "/v1/projects/:id/eval/compare",
  safe(async (req, res) => {
    const projectId = await projectOr404(req, res);
    if (projectId === null) return;

    const baseId = parseId(typeof req.query.base === "string" ? req.query.base : undefined);
    const headId = parseId(typeof req.query.head === "string" ? req.query.head : undefined);
    if (baseId === null || headId === null) {
      res.status(400).json({ error: "base and head must be run ids, e.g. ?base=1&head=2" });
      return;
    }

    // Only one optional limit for the dashboard: fail on more than N regressions.
    const overrides: Partial<Thresholds> = {};
    if (typeof req.query.max_regressions === "string" && req.query.max_regressions !== "") {
      const n = Number(req.query.max_regressions);
      if (!Number.isInteger(n) || n < 0 || n > 100000) {
        res.status(400).json({ error: "max_regressions must be a whole number from 0 to 100000" });
        return;
      }
      overrides.max_regressions = n;
    }

    const { rows } = await pool.query(
      `SELECT r.id, r.dataset_id, d.name AS dataset, r.label, r.status, r.summary
         FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
        WHERE r.project_id = $1 AND r.id = ANY($2::bigint[])`,
      [projectId, [baseId, headId]]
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