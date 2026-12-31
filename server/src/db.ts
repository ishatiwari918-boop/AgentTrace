import "dotenv/config";
import { Pool } from "pg";

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.PG_POOL_MAX) || 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

// An idle connection can be closed by the database (Neon pauses idle databases).
// Without this handler that event would crash the whole server.
pool.on("error", (err) => {
  console.error("Postgres pool error:", err.message);
});