import test from "node:test";
import assert from "node:assert/strict";
import { compareRuns } from "../src/eval-compare";
import { summarize, type ResultRow } from "../src/eval-summary";

const res = (key: string, passed: boolean, latency: number | null = 10): ResultRow => ({
  item_key: key,
  scores: { contains: { score: passed ? 1 : 0, passed, ...(passed ? {} : { reason: "missing: x" }) } },
  latency_ms: latency,
  cost_usd: 0.001,
  error: null,
});

const run = (rows: ResultRow[], expected: number) => ({ summary: summarize(rows, expected), results: rows });

const BASE = run([res("a", true), res("b", true), res("c", false), res("d", true)], 4);
// head: a still passes, b now fails, c now passes, d has no result at all
const HEAD = run([res("a", true), res("b", false), res("c", true)], 4);

test("compare finds regressions and improvements and fails on a pass rate drop", () => {
  const c = compareRuns(BASE, HEAD);
  assert.deepEqual(c.items, { total: 4, regressed: 2, improved: 1, unchanged_pass: 1, unchanged_fail: 0 });
  assert.deepEqual(c.regressions.map((r) => r.key), ["b", "d"]);
  assert.equal(c.regressions[0].failed_scorers[0].scorer, "contains");
  assert.equal(c.regressions[1].head_missing, true);
  assert.deepEqual(c.improvements, [{ key: "c" }]);
  assert.equal(c.pass_rate.base, 0.75);
  assert.equal(c.pass_rate.head, 0.5);
  assert.equal(c.pass_rate.delta, -0.25);
  assert.equal(c.verdict, "fail");
  assert.equal(c.reasons.length, 1);
  assert.match(c.reasons[0], /pass rate/);
});

test("comparing a run with itself passes with no reasons", () => {
  const c = compareRuns(BASE, BASE);
  assert.equal(c.verdict, "pass");
  assert.deepEqual(c.reasons, []);
  assert.equal(c.regressions.length, 0);
  assert.equal(c.items.regressed, 0);
});

test("thresholds can be loosened or tightened", () => {
  assert.equal(compareRuns(BASE, HEAD, { max_pass_rate_drop: 0.3 }).verdict, "pass");
  const strict = compareRuns(BASE, HEAD, { max_pass_rate_drop: 0.3, max_regressions: 0 });
  assert.equal(strict.verdict, "fail");
  assert.match(strict.reasons[0], /regressed/);
});

test("a scorer that disappeared from the head run is reported", () => {
  const two = (key: string): ResultRow => ({
    ...res(key, true),
    scores: { contains: { score: 1, passed: true }, extra: { score: 1, passed: true } },
  });
  const base = run([two("a")], 1);
  const head = run([res("a", true)], 1);
  const c = compareRuns(base, head);
  assert.equal(c.verdict, "fail");
  assert.match(c.reasons.join(" "), /scorer 'extra' ran in the base run but not in the head run/);
});

test("latency and cost limits only apply when they are set", () => {
  const base = run([res("a", true, 100), res("b", true, 100)], 2);
  const head = run([res("a", true, 200), res("b", true, 200)], 2);
  assert.equal(compareRuns(base, head).verdict, "pass");
  const c = compareRuns(base, head, { max_latency_increase_pct: 50 });
  assert.equal(c.verdict, "fail");
  assert.equal(c.latency_p95_ms.change_pct, 100);
  assert.match(c.reasons[0], /latency/);
});