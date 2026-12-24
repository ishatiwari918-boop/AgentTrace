import { Router } from "express";
import type { Request, Response } from "express";
import { pool } from "./db";
import { requireUser } from "./userauth";
import { newApiKey } from "./keys";

const router = Router();
router.use("/v1/projects", requireUser);

const MAX_PROJECTS = 20;
const MAX_ACTIVE_KEYS = 10;

type Handler = (req: Request, res: Response) => Promise<void>;
export const safe = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error(`${req.method} ${req.path} failed:`, (err as Error).message);
    res.status(500).json({ error: "Server error" });
  }
};

export function parseId(value: string | string[] | undefined): number | null {
  if (typeof value !== "string") return null;
  return /^\d{1,9}$/.test(value) ? Number(value) : null;
}

export async function ownsProject(userId: number, projectId: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    "SELECT 1 FROM projects WHERE id = $1 AND owner_id = $2",
    [projectId, userId]
  );
  return (rowCount ?? 0) > 0;
}

router.post(
  "/v1/projects",
  safe(async (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (name.length < 1 || name.length > 100) {
      res.status(400).json({ error: "name must be 1 to 100 characters" });
      return;
    }
    const userId: number = res.locals.userId;

    const count = await pool.query(
      "SELECT count(*)::int AS n FROM projects WHERE owner_id = $1",
      [userId]
    );
    if (count.rows[0].n >= MAX_PROJECTS) {
      res.status(403).json({ error: `Project limit reached (${MAX_PROJECTS})` });
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const project = await client.query(
        "INSERT INTO projects (name, owner_id) VALUES ($1, $2) RETURNING id, name, created_at",
        [name, userId]
      );
      const k = newApiKey();
      await client.query(
        "INSERT INTO api_keys (project_id, key_hash, key_prefix) VALUES ($1, $2, $3)",
        [project.rows[0].id, k.hash, k.prefix]
      );
      await client.query("COMMIT");
      res.status(201).json({ project: project.rows[0], api_key: k.key });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  })
);

router.get(
  "/v1/projects",
  safe(async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.created_at,
              (SELECT count(*)::int FROM api_keys k
                WHERE k.project_id = p.id AND k.revoked_at IS NULL) AS active_keys
         FROM projects p
        WHERE p.owner_id = $1
        ORDER BY p.created_at DESC`,
      [res.locals.userId]
    );
    res.json({ projects: rows });
  })
);

router.get(
  "/v1/projects/:id/keys",
  safe(async (req, res) => {
    const projectId = parseId(req.params.id);
    if (projectId === null || !(await ownsProject(res.locals.userId, projectId))) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const { rows } = await pool.query(
      "SELECT id, key_prefix, created_at, revoked_at FROM api_keys WHERE project_id = $1 ORDER BY id",
      [projectId]
    );
    res.json({ keys: rows });
  })
);

router.post(
  "/v1/projects/:id/keys",
  safe(async (req, res) => {
    const projectId = parseId(req.params.id);
    if (projectId === null || !(await ownsProject(res.locals.userId, projectId))) {
      res.status(404).json({ error: "Project not found" });
      return;
    }
    const active = await pool.query(
      "SELECT count(*)::int AS n FROM api_keys WHERE project_id = $1 AND revoked_at IS NULL",
      [projectId]
    );
    if (active.rows[0].n >= MAX_ACTIVE_KEYS) {
      res.status(403).json({ error: `Key limit reached (${MAX_ACTIVE_KEYS} active keys)` });
      return;
    }
    const k = newApiKey();
    const { rows } = await pool.query(
      "INSERT INTO api_keys (project_id, key_hash, key_prefix) VALUES ($1, $2, $3) RETURNING id, key_prefix, created_at",
      [projectId, k.hash, k.prefix]
    );
    res.status(201).json({ key: rows[0], api_key: k.key });
  })
);

router.delete(
  "/v1/projects/:id/keys/:keyId",
  safe(async (req, res) => {
    const projectId = parseId(req.params.id);
    const keyId = parseId(req.params.keyId);
    if (projectId === null || keyId === null || !(await ownsProject(res.locals.userId, projectId))) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const { rowCount } = await pool.query(
      "UPDATE api_keys SET revoked_at = now() WHERE id = $1 AND project_id = $2 AND revoked_at IS NULL",
      [keyId, projectId]
    );
    if (!rowCount) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.status(204).end();
  })
);

export default router;