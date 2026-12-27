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
const emailA = `evaltest_${stamp}_a@example.com`;
const emailB = `evaltest_${stamp}_b@example.com`;
const password = "test-password-123";
let keyA = "";
let keyB = "";
let runBase = 0; // 2 of 3 items pass
let runHead = 0; // 1 of 3 items pass, 1 item missing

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

const ok = (status: number) => status >= 200 && status < 300;
const score = (v: number, passed: boolean, reason?: string) => ({ score: v, passed, ...(reason ? { reason } : {}) });

async function cleanup() {
  const mine = `(SELECT p.id FROM projects p JOIN users u ON u.id = p.owner_id WHERE u.email LIKE 'evaltest\\_%@example.com')`;
  await pool.query(`DELETE FROM eval_results WHERE run_id IN (SELECT id FROM eval_runs WHERE project_id IN ${mine})`);
  await pool.query(`DELETE FROM eval_runs WHERE project_id IN ${mine}`);
  await pool.query(
    `DELETE FROM dataset_items WHERE dataset_id IN (SELECT id FROM datasets WHERE project_id IN ${mine})`
  );
  await pool.query(`DELETE FROM datasets WHERE project_id IN ${mine}`);
  await pool.query("DELETE FROM users WHERE email LIKE 'evaltest\\_%@example.com'");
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

test("set up two users, each with a project and an API key", async () => {
  for (const [email, name] of [
    [emailA, "evaltest-a"],
    [emailB, "evaltest-b"],
  ]) {
    assert.equal((await call("POST", "/v1/auth/register", { body: { email, password } })).status, 201);
    const login = await call("POST", "/v1/auth/login", { body: { email, password } });
    assert.equal(login.status, 200);
    const created = await call("POST", "/v1/projects", { auth: login.json.token, body: { name } });
    assert.equal(created.status, 201);
    if (email === emailA) keyA = created.json.api_key;
    else keyB = created.json.api_key;
  }
  assert.match(keyA, /^at_/);
  assert.match(keyB, /^at_/);
});

test("datasets: upload, read back, upsert without duplicating, reject duplicate keys", async () => {
  const items = [
    { key: "a", input: "question a", expected: { contains: ["alpha"] } },
    { key: "b", input: "question b", expected: { contains: ["beta"] } },
    { key: "c", input: "question c", expected: { contains: ["gamma"] } },
  ];
  const put = await call("PUT", "/v1/eval/datasets/qa/items", { auth: keyA, body: { items } });
  assert.ok(ok(put.status), `PUT status ${put.status}`);

  const list = await call("GET", "/v1/eval/datasets/qa/items", { auth: keyA });
  assert.equal(list.status, 200);
  const rows: any[] = list.json.items ?? list.json;
  assert.deepEqual(rows.map((r) => r.key ?? r.item_key).sort(), ["a", "b", "c"]);

  // uploading item "b" again changes it and does not add a fourth item
  const again = await call("PUT", "/v1/eval/datasets/qa/items", {
    auth: keyA,
    body: { items: [{ key: "b", input: "question b v2", expected: { contains: ["beta"] } }] },
  });
  assert.ok(ok(again.status));
  const after2 = await call("GET", "/v1/eval/datasets/qa/items", { auth: keyA });
  const rows2: any[] = after2.json.items ?? after2.json;
  assert.equal(rows2.length, 3);

  const dup = await call("PUT", "/v1/eval/datasets/qa/items", {
    auth: keyA,
    body: { items: [{ key: "x", input: "1" }, { key: "x", input: "2" }] },
  });
  assert.equal(dup.status, 400);

  const datasets = await call("GET", "/v1/eval/datasets", { auth: keyA });
  assert.equal(datasets.status, 200);
  assert.ok(JSON.stringify(datasets.json).includes('"qa"'));
});

test("a run: upload results, finish, and get the right summary", async () => {
  const created = await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "base" } });
  assert.equal(created.status, 201);
  assert.equal(created.json.item_count, 3);
  runBase = created.json.run_id;

  const sent = await call("POST", `/v1/eval/runs/${runBase}/results`, {
    auth: keyA,
    body: {
      results: [
        { key: "a", output: { answer: "alpha" }, scores: { contains: score(1, true) }, latency_ms: 100 },
        { key: "b", output: { answer: "beta" }, scores: { contains: score(1, true) }, latency_ms: 200 },
        { key: "c", output: { answer: "?" }, scores: { contains: score(0, false, "missing: gamma") }, latency_ms: 300 },
      ],
    },
  });
  assert.equal(sent.status, 200);
  assert.equal(sent.json.saved, 3);

  const fin = await call("POST", `/v1/eval/runs/${runBase}/finish`, { auth: keyA });
  assert.equal(fin.status, 200);
  assert.equal(fin.json.status, "finished");
  const s = fin.json.summary;
  assert.equal(s.items_expected, 3);
  assert.equal(s.items_completed, 3);
  assert.equal(s.items_missing, 0);
  assert.equal(s.pass_rate, 0.6667);
  assert.equal(s.scorers.contains.mean, 0.6667);
  assert.equal(s.scorers.contains.pass_rate, 0.6667);
  assert.equal(s.scorers.contains.count, 3);
  assert.equal(s.latency_ms.p50, 200);

  // finishing again just returns the same summary
  const again = await call("POST", `/v1/eval/runs/${runBase}/finish`, { auth: keyA });
  assert.equal(again.status, 200);
  assert.equal(again.json.summary.pass_rate, 0.6667);

  const one = await call("GET", `/v1/eval/runs/${runBase}`, { auth: keyA });
  assert.equal(one.status, 200);
  assert.equal(one.json.results.length, 3);
  assert.equal(one.json.run.label, "base");

  const runs = await call("GET", "/v1/eval/runs?dataset=qa", { auth: keyA });
  assert.equal(runs.status, 200);
  assert.ok(runs.json.runs.some((r: any) => r.id === runBase));
});

test("eval endpoints reject bad input, finished runs, unknown things and bad keys", async () => {
  assert.equal((await call("GET", "/v1/eval/runs")).status, 401);
  assert.equal((await call("GET", "/v1/eval/runs", { auth: "at_" + "0".repeat(48) })).status, 401);

  assert.equal((await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "no-such-dataset" } })).status, 404);
  assert.equal((await call("POST", "/v1/eval/runs", { auth: keyA, body: {} })).status, 400);
  assert.equal((await call("GET", "/v1/eval/runs/999999999", { auth: keyA })).status, 404);

  // results to a finished run
  const late = await call("POST", `/v1/eval/runs/${runBase}/results`, {
    auth: keyA,
    body: { results: [{ key: "a", scores: { contains: score(1, true) } }] },
  });
  assert.equal(late.status, 409);

  // results to an open run: unknown key, bad score, empty list
  const open = await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "open" } });
  const openId = open.json.run_id;
  const unknown = await call("POST", `/v1/eval/runs/${openId}/results`, {
    auth: keyA,
    body: { results: [{ key: "not-in-dataset", scores: { contains: score(1, true) } }] },
  });
  assert.equal(unknown.status, 400);
  const badScore = await call("POST", `/v1/eval/runs/${openId}/results`, {
    auth: keyA,
    body: { results: [{ key: "a", scores: { contains: { score: 2, passed: true } } }] },
  });
  assert.equal(badScore.status, 400);
  assert.equal((await call("POST", `/v1/eval/runs/${openId}/results`, { auth: keyA, body: { results: [] } })).status, 400);
});

test("compare: a worse run fails with the right regressions, the reverse passes", async () => {
  const created = await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "head" } });
  runHead = created.json.run_id;
  // a still passes, b now fails, c has no result at all
  await call("POST", `/v1/eval/runs/${runHead}/results`, {
    auth: keyA,
    body: {
      results: [
        { key: "a", scores: { contains: score(1, true) }, latency_ms: 100 },
        { key: "b", scores: { contains: score(0, false, "missing: beta") }, latency_ms: 100 },
      ],
    },
  });
  const fin = await call("POST", `/v1/eval/runs/${runHead}/finish`, { auth: keyA });
  assert.equal(fin.json.summary.items_missing, 1);
  assert.equal(fin.json.summary.pass_rate, 0.3333);

  const worse = await call("GET", `/v1/eval/compare?base=${runBase}&head=${runHead}`, { auth: keyA });
  assert.equal(worse.status, 200);
  assert.equal(worse.json.verdict, "fail");
  assert.equal(worse.json.dataset, "qa");
  assert.deepEqual(worse.json.items, { total: 3, regressed: 1, improved: 0, unchanged_pass: 1, unchanged_fail: 1 });
  assert.deepEqual(worse.json.regressions.map((r: any) => r.key), ["b"]);
  assert.ok(worse.json.reasons.some((r: string) => /pass rate/.test(r)));
  assert.ok(worse.json.pass_rate.delta < 0);

  const better = await call("GET", `/v1/eval/compare?base=${runHead}&head=${runBase}`, { auth: keyA });
  assert.equal(better.status, 200);
  assert.equal(better.json.verdict, "pass");
  assert.equal(better.json.items.improved, 1);

  const loose = await call(
    "GET",
    `/v1/eval/compare?base=${runBase}&head=${runHead}&max_pass_rate_drop=1&max_scorer_mean_drop=1`,
    { auth: keyA }
  );
  assert.equal(loose.json.verdict, "pass");

  const strict = await call(
    "GET",
    `/v1/eval/compare?base=${runBase}&head=${runHead}&max_pass_rate_drop=1&max_scorer_mean_drop=1&max_regressions=0`,
    { auth: keyA }
  );
  assert.equal(strict.json.verdict, "fail");
  assert.ok(strict.json.reasons.some((r: string) => /regressed/.test(r)));
});

test("compare input checks: missing params, bad thresholds, unfinished run, other dataset", async () => {
  assert.equal((await call("GET", "/v1/eval/compare", { auth: keyA })).status, 400);
  assert.equal(
    (await call("GET", `/v1/eval/compare?base=${runBase}&head=${runHead}&max_pass_rate_drop=5`, { auth: keyA })).status,
    400
  );
  assert.equal((await call("GET", `/v1/eval/compare?base=${runBase}&head=999999999`, { auth: keyA })).status, 404);

  const unfinished = await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "qa", label: "never-finished" } });
  assert.equal(
    (await call("GET", `/v1/eval/compare?base=${runBase}&head=${unfinished.json.run_id}`, { auth: keyA })).status,
    409
  );

  await call("PUT", "/v1/eval/datasets/other/items", { auth: keyA, body: { items: [{ key: "z", input: "z" }] } });
  const otherRun = await call("POST", "/v1/eval/runs", { auth: keyA, body: { dataset: "other" } });
  await call("POST", `/v1/eval/runs/${otherRun.json.run_id}/finish`, { auth: keyA });
  assert.equal(
    (await call("GET", `/v1/eval/compare?base=${runBase}&head=${otherRun.json.run_id}`, { auth: keyA })).status,
    400
  );
});

test("another project cannot see or compare someone else's runs", async () => {
  assert.equal((await call("GET", `/v1/eval/runs/${runBase}`, { auth: keyB })).status, 404);
  assert.equal(
    (await call("GET", `/v1/eval/compare?base=${runBase}&head=${runHead}`, { auth: keyB })).status,
    404
  );
  assert.equal((await call("POST", `/v1/eval/runs/${runBase}/finish`, { auth: keyB })).status, 404);
  const list = await call("GET", "/v1/eval/runs", { auth: keyB });
  assert.equal(list.status, 200);
  assert.equal(list.json.runs.length, 0);
});