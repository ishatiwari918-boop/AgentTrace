import { Router } from "express";
import { pool } from "./db";
import { requireUser } from "./userauth";
import { ownsProject, parseId, safe } from "./projects";

const router = Router();
router.use("/v1/projects/:id/stats", requireUser);

const DEFAULT_DAYS = 7;
const MAX_DAYS = 90;

const toNum = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const round1 = (v: number | null): number | null => (v === null ? null : Math.round(v * 10) / 10);

const SQL = `
  SELECT to_char(day, 'YYYY-MM-DD') AS day,
         (count(*) FILTER (WHERE parent_id IS NULL))::int AS traces,
         (count(*) FILTER (WHERE status = 'error'))::int AS error_spans,
         avg(dur_ms)::float8 AS avg_ms,
         (percentile_cont(0.5) WITHIN GROUP (ORDER BY dur_ms))::float8 AS p50_ms,
         (percentile_cont(0.95) WITHIN GROUP (ORDER BY dur_ms))::float8 AS p95_ms,
         COALESCE(sum(tokens_in), 0)::float8 AS tokens_in,
         COALESCE(sum(tokens_out), 0)::float8 AS tokens_out,
         COALESCE(sum(cost_usd), 0)::float8 AS cost_usd
    FROM (
      SELECT date_trunc('day', start_time AT TIME ZONE 'UTC') AS day,
             parent_id, status, tokens_in, tokens_out, cost_usd,
             CASE WHEN parent_id IS NULL
                  THEN EXTRACT(EPOCH FROM (end_time - start_time)) * 1000 END AS dur_ms
        FROM spans
       WHERE project_id = $1
         AND start_time >= (date_trunc('day', now() AT TIME ZONE 'UTC') - ($2::int - 1) * interval '1 day') AT TIME ZONE 'UTC'
    ) s
   GROUP BY ROLLUP (day)
   ORDER BY day NULLS LAST`;

type Stat = {
  day?: string;
  traces: number;
  error_spans: number;
  avg_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
};

function shape(r: any): Stat {
  return {
    traces: r.traces,
    error_spans: r.error_spans,
    avg_ms: round1(toNum(r.avg_ms)),
    p50_ms: round1(toNum(r.p50_ms)),
    p95_ms: round1(toNum(r.p95_ms)),
    tokens_in: Number(r.tokens_in),
    tokens_out: Number(r.tokens_out),
    cost_usd: Number(r.cost_usd),
  };
}

router.get(
  "/v1/projects/:id/stats",
  safe(async (req, res) => {
    const projectId = parseId(req.params.id);
    if (projectId === null || !(await ownsProject(res.locals.userId, projectId))) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const days = typeof req.query.days === "string" ? Number(req.query.days) : DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
      res.status(400).json({ error: `days must be a whole number from 1 to ${MAX_DAYS}` });
      return;
    }

    let rows: any[] = [];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL work_mem = '64MB'");
      rows = (await client.query(SQL, [projectId, days])).rows;
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const empty: Stat = {
      traces: 0, error_spans: 0, avg_ms: null, p50_ms: null, p95_ms: null,
      tokens_in: 0, tokens_out: 0, cost_usd: 0,
    };
    const byDay = new Map<string, Stat>();
    let totals: Stat = empty;
    for (const r of rows) {
      if (r.day === null) totals = shape(r);
      else byDay.set(r.day, shape(r));
    }

    const now = new Date();
    const series: Stat[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      const key = d.toISOString().slice(0, 10);
      series.push({ day: key, ...(byDay.get(key) ?? empty) });
    }

    res.json({ days, timezone: "UTC", totals, series });
  })
);

export default router;