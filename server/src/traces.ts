import { Router } from "express";
import { pool } from "./db";
import { requireUser } from "./userauth";
import { ownsProject, parseId, safe } from "./projects";

const router = Router();
router.use("/v1/projects/:id/traces", requireUser);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

// undefined = no cursor given, null = cursor is invalid
function parseCursor(raw: unknown): { t: string; id: string } | null | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (typeof raw !== "string") return null;
  try {
    const c = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (typeof c?.t === "string" && typeof c?.id === "string" && /^\d{1,18}$/.test(c.id)) {
      return { t: c.t, id: c.id };
    }
  } catch {
    // fall through
  }
  return null;
}

router.get(
  "/v1/projects/:id/traces",
  safe(async (req, res) => {
    const projectId = parseId(req.params.id);
    if (projectId === null || !(await ownsProject(res.locals.userId, projectId))) {
      res.status(404).json({ error: "Project not found" });
      return;
    }

    const q = req.query;
    const limit = typeof q.limit === "string" ? Number(q.limit) : DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_LIMIT}` });
      return;
    }

    const params: unknown[] = [projectId];
    const where: string[] = ["r.project_id = $1", "r.parent_id IS NULL"];

    if (typeof q.name === "string" && q.name !== "") {
      params.push(q.name);
      where.push(`r.name = $${params.length}`);
    }
    if (typeof q.from === "string" && q.from !== "") {
      params.push(q.from);
      where.push(`r.start_time >= $${params.length}::timestamptz`);
    }
    if (typeof q.to === "string" && q.to !== "") {
      params.push(q.to);
      where.push(`r.start_time < $${params.length}::timestamptz`);
    }

    const errorExists =
      "EXISTS (SELECT 1 FROM spans e WHERE e.project_id = r.project_id AND e.trace_id = r.trace_id AND e.status = 'error')";
    if (q.status === "error") {
      where.push(errorExists);
    } else if (q.status === "ok") {
      where.push(`NOT ${errorExists}`);
    } else if (q.status !== undefined && q.status !== "") {
      res.status(400).json({ error: "status must be 'error' or 'ok'" });
      return;
    }

    const cursor = parseCursor(q.cursor);
    if (cursor === null) {
      res.status(400).json({ error: "Invalid cursor" });
      return;
    }
    if (cursor) {
      params.push(cursor.t, cursor.id);
      where.push(
        `(r.start_time, r.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`
      );
    }

    const sql = `
      WITH roots AS (
        SELECT r.id, r.trace_id, r.name, r.start_time, r.end_time,
               r.start_time::text AS cursor_ts
          FROM spans r
         WHERE ${where.join(" AND ")}
         ORDER BY r.start_time DESC, r.id DESC
         LIMIT ${limit + 1}
      )
      SELECT roots.*, agg.span_count, agg.error_count, agg.tokens, agg.cost_usd
        FROM roots
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS span_count,
                (count(*) FILTER (WHERE s.status = 'error'))::int AS error_count,
                COALESCE(sum(COALESCE(s.tokens_in, 0) + COALESCE(s.tokens_out, 0)), 0)::int AS tokens,
                COALESCE(sum(s.cost_usd), 0) AS cost_usd
           FROM spans s
          WHERE s.project_id = $1 AND s.trace_id = roots.trace_id
       ) agg
       ORDER BY roots.start_time DESC, roots.id DESC`;

    let rows: any[];
    try {
      rows = (await pool.query(sql, params)).rows;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "22007" || code === "22008" || code === "22P02") {
        res.status(400).json({ error: "Invalid cursor or date filter" });
        return;
      }
      throw err;
    }

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore
      ? Buffer.from(JSON.stringify({ t: last.cursor_ts, id: String(last.id) })).toString("base64url")
      : null;

    res.json({
      traces: page.map((r) => ({
        trace_id: r.trace_id,
        name: r.name,
        start_time: r.start_time,
        duration_ms: new Date(r.end_time).getTime() - new Date(r.start_time).getTime(),
        span_count: r.span_count,
        error_count: r.error_count,
        tokens: r.tokens,
        cost_usd: Number(r.cost_usd),
      })),
      next_cursor: nextCursor,
    });
  })
);

export default router;