import { spawn, type ChildProcess } from "node:child_process";
import { pool } from "./db";

const KEY = process.env.AGENTTRACE_KEY;
const BASE = process.env.AGENTTRACE_URL ?? "http://127.0.0.1:4000";
const PROJECT = process.env.CHAOS_PROJECT ?? "chaos";
const TOTAL = Number(process.env.TOTAL ?? 50000);
const BATCH = Number(process.env.BATCH ?? 50);
const CONC = Number(process.env.CONC ?? 5);
const KILL_MIN = Number(process.env.KILL_MIN_MS ?? 1500);
const KILL_MAX = Number(process.env.KILL_MAX_MS ?? 3500);
const CHAOS_MAX_MS = Number(process.env.CHAOS_MAX_MS ?? 40000);
const DRAIN_TIMEOUT_MS = Number(process.env.DRAIN_TIMEOUT_MS ?? 120000);
const RESEND_EVERY = 10;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function startWorker(): { proc: ChildProcess; exited: Promise<void> } {
  const proc = spawn(process.execPath, ["--import", "tsx", "src/worker.ts"], {
    stdio: "ignore",
    env: { ...process.env, LOG_WORKER: "off" },
  });
  const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
  return { proc, exited };
}

async function post(spans: unknown[]): Promise<void> {
  let lastErr = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${BASE}/v1/ingest`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ spans }),
      });
      await res.text();
      if (res.status === 202) return;
      lastErr = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) {
      lastErr = (e as Error).message;
    }
    await sleep(200 * 2 ** attempt);
  }
  throw new Error(lastErr);
}

function makeSpans(from: number, to: number) {
  const t = new Date().toISOString();
  const spans = [];
  for (let i = from; i < to; i++) {
    spans.push({
      trace_id: `chaos_t_${Math.floor(i / 8)}`,
      span_id: `chaos_s_${i}`,
      name: "chaos-span",
      start_time: t,
      end_time: t,
    });
  }
  return spans;
}

async function main() {
  if (!KEY) {
    console.error("Set $env:AGENTTRACE_KEY to the key of the chaos project first.");
    process.exit(1);
  }

  const proj = await pool.query("SELECT id FROM projects WHERE name = $1", [PROJECT]);
  if (proj.rows.length === 0) {
    console.error(`No project named '${PROJECT}'. Run: npm run create-project -- "${PROJECT}"`);
    process.exit(1);
  }
  const projectId: number = proj.rows[0].id;

  await pool.query("DELETE FROM ingest_queue WHERE project_id = $1", [projectId]);
  await pool.query("DELETE FROM dead_letter WHERE project_id = $1", [projectId]);
  await pool.query("DELETE FROM spans WHERE project_id = $1", [projectId]);

  const depth = async (): Promise<number> =>
    (await pool.query("SELECT count(*)::int AS n FROM ingest_queue WHERE project_id = $1", [projectId]))
      .rows[0].n;

  console.log(`Chaos test: ${TOTAL} spans, worker killed every ${KILL_MIN}-${KILL_MAX} ms`);

  let kills = 0;
  let chaosOn = true;
  const chaos = (async () => {
    while (chaosOn) {
      const w = startWorker();
      await sleep(KILL_MIN + Math.random() * (KILL_MAX - KILL_MIN));
      w.proc.kill();
      kills++;
      await w.exited;
    }
  })();

  const requests = Math.ceil(TOTAL / BATCH);
  let next = 0;
  let acknowledged = 0;
  let resent = 0;
  let failedRequests = 0;

  async function sender() {
    while (true) {
      const r = next++;
      if (r >= requests) return;
      const spans = makeSpans(r * BATCH, Math.min(TOTAL, (r + 1) * BATCH));
      try {
        await post(spans);
        acknowledged += spans.length;
        if (r % RESEND_EVERY === 0) {
          await post(spans);
          resent++;
        }
      } catch {
        failedRequests++;
      }
    }
  }

  const started = Date.now();
  await Promise.all(Array.from({ length: CONC }, sender));
  console.log(`Sending finished after ${((Date.now() - started) / 1000).toFixed(1)} s, worker killed ${kills} times so far`);

  while ((await depth()) > 0 && Date.now() - started < CHAOS_MAX_MS) {
    await sleep(500);
  }

  chaosOn = false;
  await chaos;

  const finalWorker = startWorker();
  const drainStart = Date.now();
  while ((await depth()) > 0 && Date.now() - drainStart < DRAIN_TIMEOUT_MS) {
    await sleep(500);
  }
  finalWorker.proc.kill();
  await finalWorker.exited;

  const spanRows = (
    await pool.query(
      "SELECT count(*)::int AS total, count(DISTINCT span_id)::int AS uniq FROM spans WHERE project_id = $1",
      [projectId]
    )
  ).rows[0];
  const dead = (await pool.query("SELECT count(*)::int AS n FROM dead_letter WHERE project_id = $1", [projectId]))
    .rows[0].n;
  const left = await depth();

  const lost = acknowledged - spanRows.uniq;
  const duplicated = spanRows.total - spanRows.uniq;
  const pass = lost === 0 && duplicated === 0 && dead === 0 && left === 0 && kills > 0;

  console.log("");
  console.log(`Worker killed:        ${kills} times`);
  console.log(`Requests failed:      ${failedRequests} (spans in them were never acknowledged)`);
  console.log(`Requests re-sent:     ${resent} (duplicate deliveries on purpose)`);
  console.log(`Spans acknowledged:   ${acknowledged}`);
  console.log(`Spans saved:          ${spanRows.total} (${spanRows.uniq} distinct)`);
  console.log(`Lost:                 ${lost}`);
  console.log(`Duplicated rows:      ${duplicated}`);
  console.log(`Dead-letter rows:     ${dead}`);
  console.log(`Queue left over:      ${left}`);
  console.log(pass ? "RESULT: PASS" : "RESULT: FAIL");

  await pool.end();
  process.exit(pass ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});