import { Router } from "express";
import { pool } from "./db";
import { apiKeyAuth } from "./auth";
import { insertSpans } from "./spans";
import { takeTokens } from "./ratelimit";

export const INGEST_MODE: "queue" | "direct" =
  process.env.INGEST_MODE === "queue" ? "queue" : "direct";

const router = Router();
const MAX_BATCH = 500;

const intOrNull = (v: unknown) => v === undefined || v === null || Number.isInteger(v);
const numberOrNull = (v: unknown) =>
  v === undefined || v === null || (typeof v === "number" && Number.isFinite(v));

router.post("/v1/ingest", apiKeyAuth, async (req, res) => {
  const spans = req.body?.spans;

  if (!Array.isArray(spans) || spans.length === 0) {
    res.status(400).json({ error: "Body must be { spans: [ ... ] }" });
    return;
  }
  if (spans.length > MAX_BATCH) {
    res.status(413).json({ error: `Max ${MAX_BATCH} spans per request` });
    return;
  }
    const limit = takeTokens(res.locals.projectId, spans.length);
  if (!limit.ok) {
    res.set("Retry-After", String(limit.retryAfterSec));
    res.status(429).json({
      error: "Rate limit exceeded for this project",
      retry_after_seconds: limit.retryAfterSec,
    });
    return;
  }

  for (const [i, s] of spans.entries()) {
    const missing = ["trace_id", "span_id", "name", "start_time", "end_time"].filter(
      (f) => typeof s?.[f] !== "string" || s[f] === ""
    );
    if (missing.length > 0) {
      res.status(400).json({ error: `Span ${i}: missing or invalid ${missing.join(", ")}` });
      return;
    }
    if (Number.isNaN(Date.parse(s.start_time)) || Number.isNaN(Date.parse(s.end_time))) {
      res.status(400).json({ error: `Span ${i}: start_time/end_time must be ISO dates` });
      return;
    }
    if (!intOrNull(s.tokens_in) || !intOrNull(s.tokens_out) || !numberOrNull(s.cost_usd)) {
      res.status(400).json({
        error: `Span ${i}: tokens_in/tokens_out must be integers and cost_usd a number`,
      });
      return;
    }
  }

  const projectId = res.locals.projectId;
  if (process.env.LOG_INGEST !== "off") {
    console.log(`ingest: received ${spans.length} spans (${INGEST_MODE})`);
  }

  if (INGEST_MODE === "queue") {
    await pool.query(
      "INSERT INTO ingest_queue (project_id, payload, span_count) VALUES ($1, $2::jsonb, $3)",
      [projectId, JSON.stringify(spans), spans.length]
    );
    res.status(202).json({ received: spans.length, queued: true });
    return;
  }

  const saved = await insertSpans(pool, projectId, spans);
  res.status(202).json({ received: spans.length, saved });
});

export default router;