import "dotenv/config";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app";
import { pool } from "../src/db";

let server: Server;
let base = "";
const stamp = Date.now();
const emailA = `evaldash_${stamp}_a@example.com`;
const emailB = `evaldash_${stamp}_b@example.com`;
const password = "test-password-123";
let tokenA = "";
let tokenB = "";
let projectA: string | number = 0;
let projectB: string | number = 0;
let keyA = "";
let runBase = 0; // 2 of 3 items pass
let runHead = 0; // 1 of 3 items pass, 1 item missing
let runOpen = 0; // never finished

async function call(method: string, path: string, opts: { auth?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.auth) headers.Authorization = `Bearer ${opts.auth}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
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
  return { status: res.status, json };
}

const score = (v: number, passed: boolean, reason?: string) => ({ score: v, passed, ...(reason ? { reason } : {}) });

async function cleanup() {
  const mine = `(SELECT p.id FROM projects p JOIN users u ON u.id = p.owner_id WHERE u.email LIKE 'evaldash\\_%@example.com')`;
  await pool.query(`DELETE FROM eval_results WHERE run_id IN (SELECT id FROM eval_runs WHERE project_id IN ${mine})`);
  await pool.query(`DELETE FROM eval_runs WHERE project_id IN ${mine}`);
  await pool.query(
    `DELETE FROM dataset_items WHERE dataset_id IN (SELECT id FROM datasets WHERE project_id IN ${mine})`
  );
  await pool.query(`DELETE FROM datasets WHERE project_id IN ${mine}`);
  await pool.query("DELETE FROM users WHERE email LIKE 'evaldash\\_%@example.com'");
}

before(async () => {
  await cleanup();
  server = createApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await cleanup();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

test("set up two users with a project each, and create runs for user A", async () => {
  for (const [email, name] of [
    [emailA, "evaldash-a"],
    [emailB, "evaldash-b"],
  ]) {
    assert.equal((await call("POST", "/v1/auth/register", { body: { email, password } })).status, 201);
    const login = await call("POST", "/v1/auth/login", { body: { email, password } });
    assert.equal(login.status, 200);
    const created = await call("POST", "/v1/projects", { auth: login.json.token, body: { name } });
    assert.equal(created.status, 201);
    if (email === emailA) {
      tokenA = login.json.token;
      projectA = created.json.project.id;
      keyA = created.json.api_key;
    } else {
      tokenB = login.json.token;
      projectB = created.json.project.id;
    }
  }

  const items = [
    { key: "a", input: "question a", expected: { contains: ["alpha"] } },
    { key: "b", input: "question b", expected: { contains: ["beta"] } },
    { key: "c", input: "question c", expected: { contains: ["gamma"] } },
  ];
  assert.equal((await call("PUT", "/v1/eval/datasets/qa/items", { auth: keyA, body: { items } })).status, 200);

  // base run: a and b pass, c fails
  runBase = (await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "base" } })).json.run_id;
  await call("POST", `/v1/eval/runs/${runBase}/results`, {
    auth: keyA,
    body: {
      results: [
        { key: "a", output: { answer: "alpha" }, scores: { contains: score(1, true) }, latency_ms: 100 },
        { key: "b", output: { answer: "beta" }, scores: { contains: score(1, true) }, latency_ms: 200 },
        { key: "c", output: { answer: "?" }, scores: { contains: score(0, false, "missing: gamma") }, latency_ms: 300 },
      ],
    },
  });
  assert.equal((await call("POST", `/v1/eval/runs/${runBase}/finish`, { auth: keyA })).status, 200);

  // head run: a passes, b now fails, c has no result
  runHead = (await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "head" } })).json.run_id;
  await call("POST", `/v1/eval/runs/${runHead}/results`, {
    auth: keyA,
    body: {
      results: [
        { key: "a", scores: { contains: score(1, true) }, latency_ms: 100 },
        { key: "b", scores: { contains: score(0, false, "missing: beta") }, latency_ms: 100 },
      ],
    },
  });
  assert.equal((await call("POST", `/v1/eval/runs/${runHead}/finish`, { auth: keyA })).status, 200);

  // a run that is never finished
  runOpen = (await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "open" } })).json.run_id;
});

test("dashboard: list runs, newest first, with a limit", async () => {
  const list = await call("GET", `/v1/projects/${projectA}/eval/runs`, { auth: tokenA });
  assert.equal(list.status, 200);
  const ids: number[] = list.json.runs.map((r: any) => r.id);
  assert.deepEqual(ids, [...ids].sort((x, y) => y - x));
  assert.ok(ids.includes(runBase) && ids.includes(runHead) && ids.includes(runOpen));

  const base = list.json.runs.find((r: any) => r.id === runBase);
  assert.equal(base.label, "base");
  assert.equal(base.dataset, "qa");
  assert.equal(base.status, "finished");
  assert.equal(base.summary.pass_rate, 0.6667);

  const one = await call("GET", `/v1/projects/${projectA}/eval/runs?limit=1`, { auth: tokenA });
  assert.equal(one.json.runs.length, 1);
  assert.equal(one.json.runs[0].id, runOpen);

  assert.equal((await call("GET", `/v1/projects/${projectA}/eval/runs?limit=0`, { auth: tokenA })).status, 400);
  assert.equal((await call("GET", `/v1/projects/${projectA}/eval/runs?limit=abc`, { auth: tokenA })).status, 400);
});

test("dashboard: run detail returns the run and its results", async () => {
  const one = await call("GET", `/v1/projects/${projectA}/eval/runs/${runBase}`, { auth: tokenA });
  assert.equal(one.status, 200);
  assert.equal(one.json.run.label, "base");
  assert.equal(one.json.results.length, 3);
  const c = one.json.results.find((r: any) => r.key === "c");
  assert.equal(c.scores.contains.passed, false);
  assert.equal(c.scores.contains.reason, "missing: gamma");

  assert.equal((await call("GET", `/v1/projects/${projectA}/eval/runs/999999999`, { auth: tokenA })).status, 404);
  assert.equal((await call("GET", `/v1/projects/${projectA}/eval/runs/abc`, { auth: tokenA })).status, 404);
});

test("dashboard: compare gives the right verdicts and rejects bad input", async () => {
  const worse = await call("GET", `/v1/projects/${projectA}/eval/compare?base=${runBase}&head=${runHead}`, {
    auth: tokenA,
  });
  assert.equal(worse.status, 200);
  assert.equal(worse.json.verdict, "fail");
  assert.deepEqual(worse.json.regressions.map((r: any) => r.key), ["b"]);
  assert.equal(worse.json.items.regressed, 1);

  const better = await call("GET", `/v1/projects/${projectA}/eval/compare?base=${runHead}&head=${runBase}`, {
    auth: tokenA,
  });
  assert.equal(better.json.verdict, "pass");
  assert.equal(better.json.items.improved, 1);

  const strictOk = await call(
    "GET",
    `/v1/projects/${projectA}/eval/compare?base=${runHead}&head=${runBase}&max_regressions=0`,
    { auth: tokenA }
  );
  assert.equal(strictOk.json.verdict, "pass");

  const badLimit = (v: string) =>
    call("GET", `/v1/projects/${projectA}/eval/compare?base=${runBase}&head=${runHead}&max_regressions=${v}`, {
      auth: tokenA,
    });
  assert.equal((await badLimit("-1")).status, 400);
  assert.equal((await badLimit("x")).status, 400);

  assert.equal((await call("GET", `/v1/projects/${projectA}/eval/compare`, { auth: tokenA })).status, 400);
  assert.equal(
    (await call("GET", `/v1/projects/${projectA}/eval/compare?base=${runBase}&head=999999999`, { auth: tokenA })).status,
    404
  );
  assert.equal(
    (await call("GET", `/v1/projects/${projectA}/eval/compare?base=${runBase}&head=${runOpen}`, { auth: tokenA })).status,
    409
  );
});

test("dashboard eval routes need a login token, not an API key", async () => {
  const path = `/v1/projects/${projectA}/eval/runs`;
  assert.equal((await call("GET", path)).status, 401);
  assert.equal((await call("GET", path, { auth: keyA })).status, 401);
});

test("another user cannot see or compare someone else's runs", async () => {
  const other = (path: string) => call("GET", `/v1/projects/${projectA}/eval/${path}`, { auth: tokenB });
  assert.equal((await other("runs")).status, 404);
  assert.equal((await other(`runs/${runBase}`)).status, 404);
  assert.equal((await other(`compare?base=${runBase}&head=${runHead}`)).status, 404);

  // a run id from project A cannot be read through user B's own project either
  assert.equal((await call("GET", `/v1/projects/${projectB}/eval/runs/${runBase}`, { auth: tokenB })).status, 404);

  const mine = await call("GET", `/v1/projects/${projectB}/eval/runs`, { auth: tokenB });
  assert.equal(mine.status, 200);
  assert.equal(mine.json.runs.length, 0);
});