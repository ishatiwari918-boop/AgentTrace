import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../src/eval-summary";

test("summarize computes pass rate, scorer means, latency and cost", () => {
  const s = summarize(
    [
      {
        item_key: "a",
        scores: { exact: { score: 1, passed: true }, judge: { score: 0.8, passed: true } },
        latency_ms: 100,
        cost_usd: 0.001,
        error: null,
      },
      {
        item_key: "b",
        scores: { exact: { score: 0, passed: false }, judge: { score: 0.4, passed: false } },
        latency_ms: 300,
        cost_usd: 0.002,
        error: null,
      },
      { item_key: "c", scores: {}, latency_ms: 200, cost_usd: null, error: "boom" },
    ],
    4
  );

  assert.equal(s.items_expected, 4);
  assert.equal(s.items_completed, 3);
  assert.equal(s.items_missing, 1);
  assert.equal(s.items_errored, 1);
  assert.equal(s.pass_rate, 0.25);
  assert.deepEqual(s.scorers.exact, { mean: 0.5, pass_rate: 0.5, count: 2 });
  assert.deepEqual(s.scorers.judge, { mean: 0.6, pass_rate: 0.5, count: 2 });
  assert.deepEqual(s.latency_ms, { avg: 200, p50: 200, p95: 290 });
  assert.equal(s.cost_usd, 0.003);
});

test("summarize handles an empty run", () => {
  const s = summarize([], 0);
  assert.equal(s.pass_rate, null);
  assert.deepEqual(s.scorers, {});
  assert.deepEqual(s.latency_ms, { avg: null, p50: null, p95: null });
  assert.equal(s.cost_usd, 0);
});

test("an item with no scores, or with an error, never counts as passed", () => {
  const s = summarize(
    [
      { item_key: "a", scores: {}, latency_ms: null, cost_usd: null, error: null },
      {
        item_key: "b",
        scores: { exact: { score: 1, passed: true } },
        latency_ms: null,
        cost_usd: null,
        error: "crashed after scoring",
      },
    ],
    2
  );
  assert.equal(s.pass_rate, 0);
});