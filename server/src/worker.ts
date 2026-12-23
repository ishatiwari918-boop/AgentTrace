import { pool } from "./db";
import { insertSpans } from "./spans";

const CLAIM = Number(process.env.WORKER_CLAIM ?? 10);
const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 200);
const MAX_ATTEMPTS = Number(process.env.WORKER_MAX_ATTEMPTS ?? 5);
const QUIET = process.env.LOG_WORKER === "off";

let stopping = false;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CLAIM_SQL = `SELECT id, project_id, payload, span_count, attempts, created_at
                     FROM ingest_queue
                    ORDER BY id
                    LIMIT $1
                      FOR UPDATE SKIP LOCKED`;

// Fast path: claim a few requests and save them all in one transaction.
async function processBatch(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(CLAIM_SQL, [CLAIM]);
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

// Slow path: used after a batch fails. Handles each request on its own so one
// bad request cannot block the good ones. Bad requests are counted, and after
// MAX_ATTEMPTS they move to the dead_letter table.
async function processOneByOne(): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(CLAIM_SQL, [CLAIM]);
    let saved = 0;

    for (const row of rows) {
      await client.query("SAVEPOINT one");
      try {
        await insertSpans(client, row.project_id, row.payload);
        await client.query("DELETE FROM ingest_queue WHERE id = $1", [row.id]);
        await client.query("RELEASE SAVEPOINT one");
        saved += row.payload.length;
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT one");
        await client.query("RELEASE SAVEPOINT one");
        const message = (err as Error).message.slice(0, 500);
        const attempts = row.attempts + 1;

        if (attempts >= MAX_ATTEMPTS) {
          await client.query(
            `INSERT INTO dead_letter
               (project_id, payload, span_count, attempts, last_error, queued_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [row.project_id, JSON.stringify(row.payload), row.span_count, attempts, message, row.created_at]
          );
          await client.query("DELETE FROM ingest_queue WHERE id = $1", [row.id]);
          console.error(
            `worker: request ${row.id} moved to dead_letter after ${attempts} attempts (${message})`
          );
        } else {
          await client.query(
            "UPDATE ingest_queue SET attempts = $2, last_error = $3 WHERE id = $1",
            [row.id, attempts, message]
          );
        }
      }
    }

    await client.query("COMMIT");
    return saved;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function main() {
  console.log(
    `Worker started (claims up to ${CLAIM} requests at a time, max ${MAX_ATTEMPTS} attempts)`
  );
  let failures = 0;
  while (!stopping) {
    try {
      let n: number;
      try {
        n = await processBatch();
      } catch (err) {
        console.error(
          `worker: batch failed (${(err as Error).message}); retrying requests one by one`
        );
        n = await processOneByOne();
      }
      failures = 0;
      if (n === 0) {
        await sleep(IDLE_MS);
      } else if (!QUIET) {
        console.log(`worker: processed ${n} spans`);
      }
    } catch (err) {
      failures++;
      const wait = Math.min(1000 * 2 ** (failures - 1), 15000);
      console.error(`worker: database problem (${(err as Error).message}); retrying in ${wait} ms`);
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