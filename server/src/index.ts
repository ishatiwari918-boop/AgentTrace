import "dotenv/config";
import express from "express";
import { pool } from "./db";
import ingest, { INGEST_MODE } from "./ingest";
import { RATE_LIMIT } from "./ratelimit";
import users from "./users";
import projects from "./projects";
import traces from "./traces";
import stats from "./stats";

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

const port = Number(process.env.PORT) || 4000;
const server = app.listen(port);

server.on("listening", () => {
  console.log(`AgentTrace server on :${port} (ingest mode: ${INGEST_MODE})`);
});

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${port} is already in use. Stop the other server first.`);
  } else {
    console.error("Server error:", err.message);
  }
  process.exit(1);
});