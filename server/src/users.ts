import { Router } from "express";
import { pool } from "./db";
import { hashPassword, verifyPassword } from "./password";
import { requireUser, signToken } from "./userauth";

const router = Router();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DUMMY_HASH = `${"00".repeat(16)}:${"00".repeat(64)}`;

const failures = new Map<string, { count: number; resetAt: number }>();
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60 * 1000;

function blocked(key: string): boolean {
  const entry = failures.get(key);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    failures.delete(key);
    return false;
  }
  return entry.count >= MAX_FAILURES;
}

function recordFailure(key: string) {
  const entry = failures.get(key);
  if (!entry || Date.now() > entry.resetAt) {
    failures.set(key, { count: 1, resetAt: Date.now() + WINDOW_MS });
  } else {
    entry.count++;
  }
}

function readCredentials(body: any): { email: string; password: string } | null {
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!EMAIL_RE.test(email) || email.length > 200) return null;
  if (password.length < 8 || password.length > 200) return null;
  return { email, password };
}

router.post("/v1/auth/register", async (req, res) => {
  const creds = readCredentials(req.body);
  if (!creds) {
    res.status(400).json({ error: "Provide a valid email and a password of 8 to 200 characters" });
    return;
  }
  try {
    const passwordHash = await hashPassword(creds.password);
    const { rows } = await pool.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email",
      [creds.email, passwordHash]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      res.status(409).json({ error: "Email already registered" });
      return;
    }
    console.error("register failed:", (err as Error).message);
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/v1/auth/login", async (req, res) => {
  const creds = readCredentials(req.body);
  if (!creds) {
    res.status(401).json({ error: "Invalid email or password" });
    return;
  }
  const key = `${req.ip}|${creds.email}`;
  if (blocked(key)) {
    res.status(429).json({ error: "Too many failed attempts. Try again in 15 minutes." });
    return;
  }
  try {
    const { rows } = await pool.query(
      "SELECT id, email, password_hash FROM users WHERE email = $1",
      [creds.email]
    );
    const user = rows[0];
    const ok = await verifyPassword(creds.password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) {
      recordFailure(key);
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }
    failures.delete(key);
    res.json({ token: signToken(user.id), user: { id: user.id, email: user.email } });
  } catch (err) {
    console.error("login failed:", (err as Error).message);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/v1/me", requireUser, async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, email FROM users WHERE id = $1", [res.locals.userId]);
    if (rows.length === 0) {
      res.status(401).json({ error: "Invalid or expired token" });
      return;
    }
    res.json(rows[0]);
  } catch (err) {
    console.error("me failed:", (err as Error).message);
    res.status(500).json({ error: "Server error" });
  }
});

export default router;