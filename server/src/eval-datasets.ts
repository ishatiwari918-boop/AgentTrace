import { Router } from "express";
import { pool } from "./db";
import { apiKeyAuth } from "./auth";
import { safe } from "./projects";

const router = Router();
router.use("/v1/eval", apiKeyAuth);

const MAX_ITEMS_PER_REQUEST = 500;
const MAX_ITEMS_PER_DATASET = 5000;

function readName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  return name.length >= 1 && name.length <= 100 ? name : null;
}

router.put(
  "/v1/eval/datasets/:name/items",
  safe(async (req, res) => {
    const name = readName(req.params.name);
    if (!name) {
      res.status(400).json({ error: "Dataset name must be 1 to 100 characters" });
      return;
    }
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS_PER_REQUEST) {
      res.status(400).json({ error: `Body must be { items: [ ... ] } with 1 to ${MAX_ITEMS_PER_REQUEST} items` });
      return;
    }

    const seen = new Set<string>();
    const keys: string[] = [];
    const inputs: string[] = [];
    const expecteds: (string | null)[] = [];
    const metas: string[] = [];

    for (const [i, it] of items.entries()) {
      const key = typeof it?.key === "string" ? it.key.trim() : "";
      if (key.length < 1 || key.length > 100) {
        res.status(400).json({ error: `Item ${i}: key must be 1 to 100 characters` });
        return;
      }
      if (seen.has(key)) {
        res.status(400).json({ error: `Item ${i}: duplicate key '${key}' in this request` });
        return;
      }
      if (it.input === undefined || it.input === null) {
        res.status(400).json({ error: `Item ${i}: input is required` });
        return;
      }
      if (
        it.metadata !== undefined &&
        (typeof it.metadata !== "object" || it.metadata === null || Array.isArray(it.metadata))
      ) {
        res.status(400).json({ error: `Item ${i}: metadata must be an object` });
        return;
      }
      seen.add(key);
      keys.push(key);
      inputs.push(JSON.stringify(it.input));
      expecteds.push(it.expected === undefined || it.expected === null ? null : JSON.stringify(it.expected));
      metas.push(JSON.stringify(it.metadata ?? {}));
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const ds = await client.query(
        `INSERT INTO datasets (project_id, name) VALUES ($1, $2)
         ON CONFLICT (project_id, name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [res.locals.projectId, name]
      );
      const datasetId: number = ds.rows[0].id;

      await client.query(
        `INSERT INTO dataset_items (dataset_id, item_key, input, expected, metadata)
         SELECT $1, t.k, t.i::jsonb, t.e::jsonb, t.m::jsonb
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS t(k, i, e, m)
         ON CONFLICT (dataset_id, item_key) DO UPDATE
           SET input = EXCLUDED.input, expected = EXCLUDED.expected, metadata = EXCLUDED.metadata`,
        [datasetId, keys, inputs, expecteds, metas]
      );

      const total: number = (
        await client.query("SELECT count(*)::int AS n FROM dataset_items WHERE dataset_id = $1", [datasetId])
      ).rows[0].n;
      if (total > MAX_ITEMS_PER_DATASET) {
        await client.query("ROLLBACK");
        res.status(400).json({ error: `A dataset can hold at most ${MAX_ITEMS_PER_DATASET} items` });
        return;
      }

      await client.query("COMMIT");
      res.json({ dataset: name, upserted: keys.length, total });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

router.get(
  "/v1/eval/datasets/:name/items",
  safe(async (req, res) => {
    const name = readName(req.params.name);
    if (!name) {
      res.status(404).json({ error: "Dataset not found" });
      return;
    }
    const ds = await pool.query("SELECT id FROM datasets WHERE project_id = $1 AND name = $2", [
      res.locals.projectId,
      name,
    ]);
    if (ds.rows.length === 0) {
      res.status(404).json({ error: "Dataset not found" });
      return;
    }
    const { rows } = await pool.query(
      `SELECT item_key AS key, input, expected, metadata
         FROM dataset_items WHERE dataset_id = $1 ORDER BY id LIMIT ${MAX_ITEMS_PER_DATASET}`,
      [ds.rows[0].id]
    );
    res.json({ dataset: name, items: rows });
  })
);

router.get(
  "/v1/eval/datasets",
  safe(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT d.name, d.created_at,
              (SELECT count(*)::int FROM dataset_items i WHERE i.dataset_id = d.id) AS item_count
         FROM datasets d WHERE d.project_id = $1 ORDER BY d.name`,
      [res.locals.projectId]
    );
    res.json({ datasets: rows });
  })
);

export default router;