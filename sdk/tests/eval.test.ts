import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/eval";
import { contains, scorer } from "../src/scorers";

function fakeServer(items: unknown[]) {
  const calls: { method: string; path: string; body: any }[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body });
    if (method === "GET" && u.pathname === "/v1/eval/datasets/qa/items") return json({ items });
    if (method === "POST" && u.pathname === "/v1/eval/runs") {
      return json({ run_id: 7, dataset: "qa", item_count: items.length }, 201);
    }
    if (method === "POST" && u.pathname === "/v1/eval/runs/7/results") {
      return json({ accepted: body.results.length });
    }
    if (method === "POST" && u.pathname === "/v1/eval/runs/7/finish") {
      return json({
        run_id: 7,
        summary: {
          pass_rate: 0.5,
          items_expected: items.length,
          items_completed: items.length,
          items_errored: 0,
          scorers: {},
          latency_ms: { avg: 1, p50: 1, p95: 1 },
          cost_usd: 0,
        },
      });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const ITEMS = [
  { key: "a", input: "q1", expected: { contains: ["x"] } },
  { key: "b", input: "q2", expected: {} },
];

test("evaluate runs the task, scores items, survives crashes and uploads results", async () => {
  const { fetchFn, calls } = fakeServer(ITEMS);
  const out = await evaluate({
    apiKey: "at_test",
    baseUrl: "http://fake",
    name: "baseline",
    dataset: "qa",
    print: false,
    fetch: fetchFn,
    task: (input) => {
      if (input === "q2") throw new Error("boom");
      return { answer: "has x" };
    },
    scorers: [
      contains(),
      scorer("crashy", () => {
        throw new Error("oops");
      }),
    ],
  });

  assert.equal(out.runId, 7);
  assert.equal(out.summary.pass_rate, 0.5);

  const created = calls.find((c) => c.method === "POST" && c.path === "/v1/eval/runs");
  assert.equal(created?.body.label, "baseline");
  assert.equal(created?.body.dataset, "qa");

  const results = calls.find((c) => c.path === "/v1/eval/runs/7/results")?.body.results;
  assert.equal(results.length, 2);
  assert.equal(results[0].key, "a");
  assert.equal(results[0].scores.contains.score, 1);
  assert.equal(results[0].scores.crashy.passed, false);
  assert.match(results[0].scores.crashy.reason, /scorer failed: oops/);
  assert.equal(results[1].error, "boom");
  assert.deepEqual(results[1].scores, {});

  assert.ok(calls.some((c) => c.path === "/v1/eval/runs/7/finish"));
});

test("evaluate skips scorers that do not apply and keeps the trace id from the task", async () => {
  const { fetchFn, calls } = fakeServer(ITEMS);
  await evaluate({
    apiKey: "at_test",
    baseUrl: "http://fake",
    name: "r",
    dataset: "qa",
    print: false,
    fetch: fetchFn,
    task: (input, ctx) => {
      ctx.setTraceId("t-" + String(input));
      return { answer: "has x" };
    },
    scorers: [contains()],
  });
  const results = calls.find((c) => c.path === "/v1/eval/runs/7/results")?.body.results;
  assert.deepEqual(Object.keys(results[0].scores), ["contains"]);
  assert.deepEqual(results[1].scores, {});
  assert.equal(results[0].trace_id, "t-q1");
  assert.equal(typeof results[0].latency_ms, "number");
});

test("evaluate rejects duplicate scorer names before calling the server", async () => {
  const { fetchFn, calls } = fakeServer(ITEMS);
  await assert.rejects(
    evaluate({
      apiKey: "at_test",
      baseUrl: "http://fake",
      name: "r",
      dataset: "qa",
      print: false,
      fetch: fetchFn,
      task: () => "x",
      scorers: [contains(), contains()],
    }),
    /unique/
  );
  assert.equal(calls.length, 0);
});