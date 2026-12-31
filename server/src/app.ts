import "dotenv/config";
import express from "express";
import cors from "cors";
import type { NextFunction, Request, Response } from "express";
import { pool } from "./db";
import ingest, { INGEST_MODE } from "./ingest";
import users from "./users";
import projects from "./projects";
import traces from "./traces";
import stats from "./stats";
import { RATE_LIMIT } from "./ratelimit";
import evalDatasets from "./eval-datasets";
import evalRuns from "./eval-runs";
import evalCompare from "./eval-compare-route";
import evalDashboard from "./eval-dashboard";

export function createApp() {
    const app = express();
      // Behind a proxy (Render), tell Express how many proxy hops to trust so req.ip is the real caller.
  if (process.env.TRUST_PROXY) app.set("trust proxy", Number(process.env.TRUST_PROXY));

  const allowedOrigins = (process.env.CORS_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  app.use(cors({ origin: allowedOrigins }));

  app.use(express.json({ limit: "1mb" }));

  app.use(express.json({ limit: "1mb" }));

  app.get("/health", async (_req, res) => {
        try {
      await pool.query("SELECT 1");
    } catch (err) {
      console.error("health check: database unreachable:", (err as Error).message);
      res.status(500).json({ status: "error", db: "down" });
      return;
    }

    let queueDepth: number | null = null;
    try {
      queueDepth = (await pool.query("SELECT count(*)::int AS n FROM ingest_queue")).rows[0].n;
    } catch {
      // table missing: run npm run migrate
    }

    res.json({
      status: "ok",
      db: "up",
      queue_depth: queueDepth,
      ingest_mode: INGEST_MODE,
      rate_limit_spans_per_sec: RATE_LIMIT > 0 ? RATE_LIMIT : "off",
    });
  });

  app.use(ingest);
  app.use(users);
  app.use(projects);
  app.use(traces);
  app.use(stats);
  app.use(evalDatasets);
  app.use(evalRuns);
  app.use(evalCompare);
    app.use(evalDashboard);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === "entity.parse.failed") {
      res.status(400).json({ error: "Invalid JSON" });
      return;
    }
    if (err?.type === "entity.too.large") {
      res.status(413).json({ error: "Request body too large" });
      return;
    }
    console.error("unhandled error:", err?.message ?? err);
    res.status(500).json({ error: "Server error" });
  });

  return app;
}