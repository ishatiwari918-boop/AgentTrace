import { Router } from "express";
import { pool } from "./db";
import { apiKeyAuth } from "./auth";
import { parseId, safe } from "./projects";
import { summarize, type ScoreEntry } from "./eval-summary";

const router = Router();
router.use("/v1/eval", apiKeyAuth);

const MAX_RESULTS_PER_REQUEST = 500;
const MAX_SCORERS = 20;
const MAX_RESULTS_PER_RUN = 5000;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readScores(raw: unknown): Record<string, ScoreEntry> | string {
  if (!isObject(raw)) return "scores must be an object";
  const entries = Object.entries(raw);
  if (entries.length > MAX_SCORERS) return `at most ${MAX_SCORERS} scorers per item`;
  const out: Record<string, ScoreEntry> = {};
  for (const [name, v] of entries) {
    if (name.length < 1 || name.length > 50) return "scorer names must be 1 to 50 characters";
    if (!isObject(v) || typeof v.score !== "number" || !Number.isFinite(v.score) || v.score < 0 || v.score > 1) {
      return `scorer '${name}': score must be a number from 0 to 1`;
    }
    if (v.passed !== undefined && typeof v.passed !== "boolean") {
      return `scorer '${name}': passed must be true or false`;
    }
    if (v.reason !== undefined && typeof v.reason !== "string") {
      return `scorer '${name}': reason must be text`;
    }
    out[name] = {
      score: v.score,
      passed: typeof v.passed === "boolean" ? v.passed : v.score >= 0.5,
      ...(typeof v.reason === "string" ? { reason: v.reason.slice(0, 1000) } : {}),
    };
  }
  return out;
}

async function loadRun(projectId: number, runIdParam: unknown) {
  const runId = parseId(runIdParam as string | undefined);
  if (runId === null) return null;
  const { rows } = await pool.query(
    `SELECT r.id, r.dataset_id, d.name AS dataset, r.label, r.status, r.config, r.summary,
            r.started_at, r.finished_at
       FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
      WHERE r.id = $1 AND r.project_id = $2`,
    [runId, projectId]
  );
  return rows[0] ?? null;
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

router.post(
  "/v1/eval/runs",
  safe(async (req, res) => {
    const datasetName = typeof req.body?.dataset === "string" ? req.body.dataset.trim() : "";
    if (datasetName.length < 1 || datasetName.length > 100) {
      res.status(400).json({ error: "dataset must be the name of an existing dataset" });
      return;
    }
    const label = req.body?.label;
    if (label !== undefined && (typeof label !== "string" || label.length > 100)) {
      res.status(400).json({ error: "label must be text of at most 100 characters" });
      return;
    }
    const config = req.body?.config;
    if (config !== undefined && !isObject(config)) {
      res.status(400).json({ error: "config must be an object" });
      return;
    }

    const ds = await pool.query(
      `SELECT d.id, (SELECT count(*)::int FROM dataset_items i WHERE i.dataset_id = d.id) AS item_count
         FROM datasets d WHERE d.project_id = $1 AND d.name = $2`,
      [res.locals.projectId, datasetName]
    );
    if (ds.rows.length === 0) {
      res.status(404).json({ error: "Dataset not found" });
      return;
    }

    const run = await pool.query(
      `INSERT INTO eval_runs (project_id, dataset_id, label, config)
       VALUES ($1, $2, $3, $4::jsonb) RETURNING id`,
      [res.locals.projectId, ds.rows[0].id, label ?? null, JSON.stringify(config ?? {})]
    );
    res.status(201).json({
      run_id: Number(run.rows[0].id),
      dataset: datasetName,
      item_count: ds.rows[0].item_count,
    });
  })
);

router.post(
  "/v1/eval/runs/:runId/results",
  safe(async (req, res) => {
    const run = await loadRun(res.locals.projectId, req.params.runId);
    if (!run) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    if (run.status !== "running") {
      res.status(409).json({ error: "Run already finished" });
      return;
    }

    const results = req.body?.results;
    if (!Array.isArray(results) || results.length === 0 || results.length > MAX_RESULTS_PER_REQUEST) {
      res.status(400).json({ error: `Body must be { results: [ ... ] } with 1 to ${MAX_RESULTS_PER_REQUEST} results` });
      return;
    }

    const seen = new Set<string>();
    const keys: string[] = [];
    const outputs: (string | null)[] = [];
    const scoresJson: string[] = [];
    const traceIds: (string | null)[] = [];
    const latencies: (number | null)[] = [];
    const costs: (number | null)[] = [];
    const errors: (string | null)[] = [];

    for (const [i, r] of results.entries()) {
      const key = typeof r?.key === "string" ? r.key.trim() : "";
      if (key.length < 1 || key.length > 100) {
        res.status(400).json({ error: `Result ${i}: key must be 1 to 100 characters` });
        return;
      }
      if (seen.has(key)) {
        res.status(400).json({ error: `Result ${i}: duplicate key '${key}' in this request` });
        return;
      }
      const scores = readScores(r.scores ?? {});
      if (typeof scores === "string") {
        res.status(400).json({ error: `Result ${i}: ${scores}` });
        return;
      }
      if (r.trace_id !== undefined && r.trace_id !== null && (typeof r.trace_id !== "string" || r.trace_id.length > 200)) {
        res.status(400).json({ error: `Result ${i}: trace_id must be text of at most 200 characters` });
        return;
      }
      if (r.latency_ms !== undefined && r.latency_ms !== null && (typeof r.latency_ms !== "number" || !Number.isFinite(r.latency_ms) || r.latency_ms < 0)) {
        res.status(400).json({ error: `Result ${i}: latency_ms must be a number of 0 or more` });
        return;
      }
      if (r.cost_usd !== undefined && r.cost_usd !== null && (typeof r.cost_usd !== "number" || !Number.isFinite(r.cost_usd) || r.cost_usd < 0)) {
        res.status(400).json({ error: `Result ${i}: cost_usd must be a number of 0 or more` });
        return;
      }
      if (r.error !== undefined && r.error !== null && typeof r.error !== "string") {
        res.status(400).json({ error: `Result ${i}: error must be text` });
        return;
      }

      seen.add(key);
      keys.push(key);
      outputs.push(r.output === undefined || r.output === null ? null : JSON.stringify(r.output));
      scoresJson.push(JSON.stringify(scores));
      traceIds.push(typeof r.trace_id === "string" ? r.trace_id : null);
      latencies.push(typeof r.latency_ms === "number" ? Math.round(r.latency_ms) : null);
      costs.push(typeof r.cost_usd === "number" ? r.cost_usd : null);
      errors.push(typeof r.error === "string" ? r.error.slice(0, 2000) : null);
    }

    const known = await pool.query(
      "SELECT item_key FROM dataset_items WHERE dataset_id = $1 AND item_key = ANY($2::text[])",
      [run.dataset_id, keys]
    );
    if (known.rows.length !== keys.length) {
      const knownKeys = new Set<string>(known.rows.map((k: any) => k.item_key));
      const unknown = keys.filter((k) => !knownKeys.has(k)).slice(0, 5);
      res.status(400).json({ error: `Keys not in the dataset: ${unknown.join(", ")}` });
      return;
    }

    await pool.query(
      `INSERT INTO eval_results (run_id, item_key, output, scores, trace_id, latency_ms, cost_usd, error)
       SELECT $1, t.k, t.o::jsonb, t.s::jsonb, t.tr, t.l, t.c, t.er
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::numeric[], $8::text[])
              AS t(k, o, s, tr, l, c, er)
       ON CONFLICT (run_id, item_key) DO UPDATE
         SET output = EXCLUDED.output, scores = EXCLUDED.scores, trace_id = EXCLUDED.trace_id,
             latency_ms = EXCLUDED.latency_ms, cost_usd = EXCLUDED.cost_usd, error = EXCLUDED.error`,
      [run.id, keys, outputs, scoresJson, traceIds, latencies, costs, errors]
    );
    res.json({ saved: keys.length });
  })
);

router.post(
  "/v1/eval/runs/:runId/finish",
  safe(async (req, res) => {
    const run = await loadRun(res.locals.projectId, req.params.runId);
    if (!run) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    if (run.status === "finished") {
      res.json({ run_id: Number(run.id), status: "finished", summary: run.summary });
      return;
    }

    const expected = (
      await pool.query("SELECT count(*)::int AS n FROM dataset_items WHERE dataset_id = $1", [run.dataset_id])
    ).rows[0].n;
    const { rows } = await pool.query(
      "SELECT item_key, scores, latency_ms, cost_usd, error FROM eval_results WHERE run_id = $1",
      [run.id]
    );
    const summary = summarize(
      rows.map((r: any) => ({
        item_key: r.item_key,
        scores: r.scores,
        latency_ms: r.latency_ms,
        cost_usd: r.cost_usd === null ? null : Number(r.cost_usd),
        error: r.error,
      })),
      expected
    );
    await pool.query(
      "UPDATE eval_runs SET status = 'finished', summary = $2::jsonb, finished_at = now() WHERE id = $1 AND status = 'running'",
      [run.id, JSON.stringify(summary)]
    );
    res.json({ run_id: Number(run.id), status: "finished", summary });
  })
);

router.get(
  "/v1/eval/runs",
  safe(async (req, res) => {
    const limit = typeof req.query.limit === "string" ? Number(req.query.limit) : 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      res.status(400).json({ error: "limit must be a whole number from 1 to 100" });
      return;
    }
    const params: unknown[] = [res.locals.projectId];
    let filter = "";
    if (typeof req.query.dataset === "string" && req.query.dataset !== "") {
      params.push(req.query.dataset);
      filter = `AND d.name = $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT r.id, d.name AS dataset, r.label, r.status, r.config, r.summary, r.started_at, r.finished_at
         FROM eval_runs r JOIN datasets d ON d.id = r.dataset_id
        WHERE r.project_id = $1 ${filter}
        ORDER BY r.id DESC LIMIT ${limit}`,
      params
    );
    res.json({ runs: rows.map(describeRun) });
  })
);

router.get(
  "/v1/eval/runs/:runId",
  safe(async (req, res) => {
    const run = await loadRun(res.locals.projectId, req.params.runId);
    if (!run) {
      res.status(404).json({ error: "Run not found" });
      return;
    }
    const { rows } = await pool.query(
      `SELECT item_key AS key, output, scores, trace_id, latency_ms, cost_usd, error
         FROM eval_results WHERE run_id = $1 ORDER BY id LIMIT ${MAX_RESULTS_PER_RUN}`,
      [run.id]
    );
    res.json({
      run: describeRun(run),
      results: rows.map((r: any) => ({ ...r, cost_usd: r.cost_usd === null ? null : Number(r.cost_usd) })),
    });
  })
);

export default router;