import "dotenv/config";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app";
import { pool } from "../src/db";
import { insertSpans } from "../src/spans";
import { orderSpans } from "../src/traces";

let server: Server;
let base = "";
const stamp = Date.now();
const emailA = `apitest_${stamp}_a@example.com`;
const emailB = `apitest_${stamp}_b@example.com`;
const password = "test-password-123";
let tokenA = "";
let tokenB = "";
let projectId = 0;
let apiKey = "";

const iso = (ms: number) => new Date(ms).toISOString();

async function api(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; rawBody?: string } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers["Content-Type"] = "application/json";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(base + path, { method, headers, body });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, json, text };
}

async function ingestWithKey(key: string, spans: unknown[]) {
  const res = await fetch(base + "/v1/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ spans }),
  });
  await res.text();
  return res.status;
}

before(async () => {
  await pool.query("DELETE FROM users WHERE email LIKE 'apitest\\_%@example.com'");
  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await pool.query("DELETE FROM users WHERE email LIKE 'apitest\\_%@example.com'");
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

test("register rejects a bad email and a short password", async () => {
  assert.equal((await api("POST", "/v1/auth/register", { body: { email: "nope", password } })).status, 400);
  assert.equal((await api("POST", "/v1/auth/register", { body: { email: emailA, password: "short" } })).status, 400);
});

test("register, duplicate register and login", async () => {
  assert.equal((await api("POST", "/v1/auth/register", { body: { email: emailA, password } })).status, 201);
  assert.equal((await api("POST", "/v1/auth/register", { body: { email: emailA, password } })).status, 409);
  assert.equal((await api("POST", "/v1/auth/register", { body: { email: emailB, password } })).status, 201);

  const wrong = await api("POST", "/v1/auth/login", { body: { email: emailA, password: "wrong-password-1" } });
  assert.equal(wrong.status, 401);

  const a = await api("POST", "/v1/auth/login", { body: { email: emailA, password } });
  assert.equal(a.status, 200);
  tokenA = a.json.token;
  const b = await api("POST", "/v1/auth/login", { body: { email: emailB, password } });
  assert.equal(b.status, 200);
  tokenB = b.json.token;
});

test("protected routes reject missing and tampered tokens, and broken JSON gets a JSON 400", async () => {
  assert.equal((await api("GET", "/v1/me")).status, 401);
  assert.equal((await api("GET", "/v1/me", { token: tokenA + "x" })).status, 401);

  const me = await api("GET", "/v1/me", { token: tokenA });
  assert.equal(me.status, 200);
  assert.equal(me.json.email, emailA);

  const broken = await api("POST", "/v1/auth/login", { rawBody: "{bad" });
  assert.equal(broken.status, 400);
  assert.equal(broken.json.error, "Invalid JSON");
});

test("a user creates a project and sees only their own", async () => {
  const created = await api("POST", "/v1/projects", { token: tokenA, body: { name: "apitest-project" } });
  assert.equal(created.status, 201);
  projectId = created.json.project.id;
  apiKey = created.json.api_key;
  assert.match(apiKey, /^at_[0-9a-f]{48}$/);

  assert.equal((await api("POST", "/v1/projects", { token: tokenA, body: { name: "   " } })).status, 400);

  const listA = await api("GET", "/v1/projects", { token: tokenA });
  assert.deepEqual(listA.json.projects.map((p: any) => p.id), [projectId]);
  const listB = await api("GET", "/v1/projects", { token: tokenB });
  assert.equal(listB.json.projects.length, 0);
});

test("another user cannot reach the project: every route returns 404", async () => {
  const routes: [string, string][] = [
    ["GET", `/v1/projects/${projectId}/keys`],
    ["POST", `/v1/projects/${projectId}/keys`],
    ["GET", `/v1/projects/${projectId}/traces`],
    ["GET", `/v1/projects/${projectId}/traces/t_any`],
    ["GET", `/v1/projects/${projectId}/stats`],
  ];
  for (const [method, path] of routes) {
    assert.equal((await api(method, path, { token: tokenB })).status, 404, `${method} ${path} as user B`);
    assert.equal((await api(method, path)).status, 401, `${method} ${path} without a token`);
  }
});

test("an API key ingests spans until it is revoked", async () => {
  const span = {
    trace_id: "t_key",
    span_id: `s_key_${stamp}`,
    name: "key-test",
    start_time: iso(Date.now() - 300_000),
    end_time: iso(Date.now() - 299_000),
  };
  assert.equal(await ingestWithKey(apiKey, [span]), 202);

  const keys = await api("GET", `/v1/projects/${projectId}/keys`, { token: tokenA });
  assert.equal(keys.json.keys.length, 1);
  const keyId = keys.json.keys[0].id;

  assert.equal((await api("DELETE", `/v1/projects/${projectId}/keys/${keyId}`, { token: tokenA })).status, 204);
  assert.equal(await ingestWithKey(apiKey, [span]), 401);
  assert.equal((await api("DELETE", `/v1/projects/${projectId}/keys/${keyId}`, { token: tokenA })).status, 404);
});

test("seed 25 traces for the read-side tests", async () => {
  await pool.query("DELETE FROM spans WHERE project_id = $1", [projectId]);
  await pool.query("DELETE FROM ingest_queue WHERE project_id = $1", [projectId]);
  const now = Date.now() - 60_000;
  const spans: unknown[] = [];
  for (let i = 0; i < 25; i++) {
    const start = now - Math.floor(i / 2) * 1000; // pairs of traces share a start time
    const bad = i % 5 === 0;
    spans.push({
      trace_id: `pt_${i}`,
      span_id: `p_root_${i}`,
      parent_id: null,
      name: "answer-question",
      start_time: iso(start),
      end_time: iso(start + 500),
    });
    spans.push({
      trace_id: `pt_${i}`,
      span_id: `p_child_${i}`,
      parent_id: `p_root_${i}`,
      name: "llm-answer",
      kind: "llm",
      start_time: iso(start + 100),
      end_time: iso(start + 300),
      tokens_in: 10,
      tokens_out: 5,
      cost_usd: 0.001,
      status: bad ? "error" : "ok",
    });
  }
  await insertSpans(pool, projectId, spans as any[]);
});

test("trace list pages through every trace exactly once, newest first", async () => {
  const seen: string[] = [];
  const starts: number[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const path: string =
      `/v1/projects/${projectId}/traces?limit=10` + (cursor ? `&cursor=${cursor}` : "");
    const r = await api("GET", path, { token: tokenA });
    assert.equal(r.status, 200);
    for (const t of r.json.traces) {
      seen.push(t.trace_id);
      starts.push(new Date(t.start_time).getTime());
      assert.equal(t.span_count, 2);
    }
    cursor = r.json.next_cursor;
    pages++;
    assert.ok(pages <= 5, "too many pages");
  } while (cursor);

  assert.equal(pages, 3);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i - 1] >= starts[i], "not newest first");
});

test("trace list filters and input checks", async () => {
  const errors = await api("GET", `/v1/projects/${projectId}/traces?status=error&limit=100`, { token: tokenA });
  assert.equal(errors.json.traces.length, 5);
  assert.ok(errors.json.traces.every((t: any) => t.error_count === 1));

  const ok = await api("GET", `/v1/projects/${projectId}/traces?status=ok&limit=100`, { token: tokenA });
  assert.equal(ok.json.traces.length, 20);

  const none = await api("GET", `/v1/projects/${projectId}/traces?name=nothing-has-this-name`, { token: tokenA });
  assert.equal(none.json.traces.length, 0);
  assert.equal(none.json.next_cursor, null);

  for (const q of ["limit=0", "limit=101", "cursor=abc", "status=bogus", "from=notadate"]) {
    assert.equal(
      (await api("GET", `/v1/projects/${projectId}/traces?${q}`, { token: tokenA })).status,
      400,
      q
    );
  }
});

test("stats has one entry per day and correct totals", async () => {
  const r = await api("GET", `/v1/projects/${projectId}/stats?days=3`, { token: tokenA });
  assert.equal(r.status, 200);
  assert.equal(r.json.series.length, 3);
  const days: string[] = r.json.series.map((s: any) => s.day);
  assert.deepEqual(days, [...days].sort());

  const t = r.json.totals;
  assert.equal(t.traces, 25);
  assert.equal(t.error_spans, 5);
  assert.equal(t.tokens_in, 250);
  assert.equal(t.tokens_out, 125);
  assert.ok(Math.abs(t.cost_usd - 0.025) < 1e-9);
  assert.equal(t.avg_ms, 500);
  assert.equal(t.p50_ms, 500);
  assert.equal(t.p95_ms, 500);
  assert.equal(r.json.series.reduce((n: number, s: any) => n + s.traces, 0), 25);

  assert.equal((await api("GET", `/v1/projects/${projectId}/stats?days=0`, { token: tokenA })).status, 400);
  assert.equal((await api("GET", `/v1/projects/${projectId}/stats?days=91`, { token: tokenA })).status, 400);
});

test("trace detail returns a messy trace in tree order with offsets", async () => {
  const T = Date.now() - 120_000;
  const mk = (id: string, parent: string | null, name: string, from: number, to: number, status = "ok") => ({
    trace_id: "t_nested",
    span_id: id,
    parent_id: parent,
    name,
    start_time: iso(T + from),
    end_time: iso(T + to),
    status,
  });
  await insertSpans(pool, projectId, [
    mk("nt_grandchild", "nt_child_a", "grandchild", 200, 400, "error"),
    mk("nt_child_b", "nt_root", "child-b", 650, 900),
    mk("nt_root", null, "root", 0, 1000),
    mk("nt_orphan", "missing_span", "orphan", 700, 800),
    mk("nt_child_a", "nt_root", "child-a", 100, 600),
  ]);

  const r = await api("GET", `/v1/projects/${projectId}/traces/t_nested`, { token: tokenA });
  assert.equal(r.status, 200);
  const spans = r.json.spans;
  assert.deepEqual(spans.map((s: any) => s.name), ["root", "child-a", "grandchild", "child-b", "orphan"]);
  assert.deepEqual(spans.map((s: any) => s.depth), [0, 1, 2, 1, 0]);
  assert.deepEqual(spans.map((s: any) => s.offset_ms), [0, 100, 200, 650, 700]);
  assert.deepEqual(spans.map((s: any) => s.duration_ms), [1000, 500, 200, 250, 100]);
  assert.equal(r.json.trace.span_count, 5);
  assert.equal(r.json.trace.error_count, 1);
  assert.equal(r.json.trace.duration_ms, 1000);

  assert.equal((await api("GET", `/v1/projects/${projectId}/traces/does_not_exist`, { token: tokenA })).status, 404);
});

test("orderSpans keeps every span even when parents form a loop", () => {
  const rows = [
    { span_id: "a", parent_id: "b" },
    { span_id: "b", parent_id: "a" },
    { span_id: "c", parent_id: null },
    { span_id: "d", parent_id: "d" },
  ];
  const out = orderSpans(rows);
  assert.equal(out.length, 4);
  assert.deepEqual(out.map((o) => o.row.span_id).sort(), ["a", "b", "c", "d"]);
});