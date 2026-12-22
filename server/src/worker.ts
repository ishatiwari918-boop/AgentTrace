import { pool } from "./db";
import { insertSpans } from "./spans";

const CLAIM = Number(process.env.WORKER_CLAIM ?? 10);
const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 200);
const QUIET = process.env.LOG_WORKER === "off";

let stopping = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function processBatch(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `SELECT id, project_id, payload
         FROM ingest_queue
        ORDER BY id
        LIMIT $1
          FOR UPDATE SKIP LOCKED`,
      [CLAIM]
    );
    if (rows.length === 0) {
      await client.query("COMMIT");
      return 0;
    }

    const byProject = new Map<number, any[]>();
    for (const row of rows) {
      const list = byProject.get(row.project_id) ?? [];
      list.push(...row.payload);
      byProject.set(row.project_id, list);
    }

    let spanCount = 0;
    for (const [projectId, spans] of byProject) {
      await insertSpans(client, projectId, spans);
      spanCount += spans.length;
    }

    await client.query("DELETE FROM ingest_queue WHERE id = ANY($1::bigint[])", [
      rows.map((r: any) => r.id),
    ]);
    await client.query("COMMIT");
    return spanCount;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  console.log(`Worker started (claims up to ${CLAIM} requests at a time)`);
  let failures = 0;
  while (!stopping) {
    try {
      const n = await processBatch();
      failures = 0;
      if (n === 0) {
        await sleep(IDLE_MS);
      } else if (!QUIET) {
        console.log(`worker: processed ${n} spans`);
      }
    } catch (err) {
      failures++;
      const wait = Math.min(1000 * 2 ** (failures - 1), 15000);
      console.error(`worker: batch failed (${(err as Error).message}); retrying in ${wait} ms`);
      await sleep(wait);
    }
  }
  await pool.end();
  console.log("Worker stopped");
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    if (stopping) process.exit(1);
    stopping = true;
  });
}

main();