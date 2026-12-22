import "dotenv/config";
import express from "express";
import { pool } from "./db";
import ingest, { INGEST_MODE } from "./ingest";

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
  } catch {
    res.status(500).json({ status: "error", db: "down" });
    return;
  }

  let queueDepth: number | null = null;
  try {
    queueDepth = (await pool.query("SELECT count(*)::int AS n FROM ingest_queue")).rows[0].n;
  } catch {
    // table missing: run npm run migrate
  }

  res.json({ status: "ok", db: "up", queue_depth: queueDepth, ingest_mode: INGEST_MODE });
});

app.use(ingest);

const port = Number(process.env.PORT) || 4000;
app.listen(port, () =>
  console.log(`AgentTrace server on :${port} (ingest mode: ${INGEST_MODE})`)
);