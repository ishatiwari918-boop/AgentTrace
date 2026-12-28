import test from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/cli-core";

const failing = {
  dataset: "qa",
  base: { id: 12, label: "retrieval" },
  head: { id: 13, label: "retrieval-degraded" },
  verdict: "fail",
  reasons: ["pass rate dropped from 85.7% to 66.7% (limit 5.0 points)"],
  items: { total: 21, regressed: 1, improved: 0, unchanged_pass: 17, unchanged_fail: 3 },
  regressions: [
    {
      key: "a05",
      head_missing: false,
      head_error: null,
      failed_scorers: [{ scorer: "retrieval_chunk", score: 0, reason: "wanted auth.js, kept: nothing" }],
    },
  ],
  improvements: [],
  pass_rate: { base: 0.857, head: 0.667, delta: -0.19 },
  scorers: { retrieval_chunk: { base: 0.8125, head: 0.5625, delta: -0.25 } },
  latency_p95_ms: { base: 12, head: 13, change_pct: 8.3 },
  cost_usd: { base: 0, head: 0, change_pct: null },
};

const passing = {
  ...failing,
  verdict: "pass",
  reasons: [],
  items: { total: 21, regressed: 0, improved: 1, unchanged_pass: 17, unchanged_fail: 3 },
  regressions: [],
  improvements: [{ key: "a05" }],
};

function fakeFetch(status: number, body: unknown) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, calls };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) }, out, err };
}

const ENV = { AGENTTRACE_API_KEY: "at_secretkey123" };

test("a failing comparison exits 1, prints the regression and never prints the key", async () => {
  const { fn, calls } = fakeFetch(200, failing);
  const c = capture();
  const code = await run(
    ["compare", "--base", "12", "--head", "13", "--max-regressions", "0", "--url", "http://fake/"],
    ENV,
    c.io,
    fn
  );
  assert.equal(code, 1);
  const text = c.out.join("\n");
  assert.match(text, /VERDICT: FAIL/);
  assert.match(text, /REGRESSED a05/);
  assert.match(text, /wanted auth\.js/);
  assert.ok(!text.includes("at_secretkey123"));
  assert.ok(!c.err.join("\n").includes("at_secretkey123"));

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^http:\/\/fake\/v1\/eval\/compare\?/);
  assert.match(calls[0].url, /base=12/);
  assert.match(calls[0].url, /head=13/);
  assert.match(calls[0].url, /max_regressions=0/);
  assert.equal(calls[0].headers.authorization, "Bearer at_secretkey123");
});

test("a passing comparison exits 0", async () => {
  const { fn } = fakeFetch(200, passing);
  const c = capture();
  const code = await run(["compare", "--base", "13", "--head", "12"], ENV, c.io, fn);
  assert.equal(code, 0);
  assert.match(c.out.join("\n"), /VERDICT: PASS/);
  assert.match(c.out.join("\n"), /improved {2}a05/);
});

test("--json prints the raw result and still uses the verdict for the exit code", async () => {
  const { fn } = fakeFetch(200, failing);
  const c = capture();
  const code = await run(["compare", "--base", "12", "--head", "13", "--json"], ENV, c.io, fn);
  assert.equal(code, 1);
  assert.equal(JSON.parse(c.out.join("\n")).verdict, "fail");
});

test("a missing API key exits 2 and says which variable to set", async () => {
  const { fn, calls } = fakeFetch(200, passing);
  const c = capture();
  const code = await run(["compare", "--base", "1", "--head", "2"], {}, c.io, fn);
  assert.equal(code, 2);
  assert.match(c.err.join("\n"), /AGENTTRACE_API_KEY/);
  assert.equal(calls.length, 0);
});

test("a server error exits 2 with the server's message", async () => {
  const { fn } = fakeFetch(404, { error: "Run not found" });
  const c = capture();
  const code = await run(["compare", "--base", "1", "--head", "999"], ENV, c.io, fn);
  assert.equal(code, 2);
  assert.match(c.err.join("\n"), /404/);
  assert.match(c.err.join("\n"), /Run not found/);
});

test("an unreachable server exits 2", async () => {
  const boom = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as unknown as typeof fetch;
  const c = capture();
  const code = await run(["compare", "--base", "1", "--head", "2"], ENV, c.io, boom);
  assert.equal(code, 2);
  assert.match(c.err.join("\n"), /Could not reach/);
});

test("bad arguments exit 2, and --help exits 0", async () => {
  const { fn, calls } = fakeFetch(200, passing);
  for (const args of [[], ["compare"], ["compare", "--base", "1"], ["compare", "--base", "x", "--head", "2"], ["frobnicate"], ["compare", "--nope"]]) {
    const c = capture();
    assert.equal(await run(args, ENV, c.io, fn), 2, args.join(" "));
  }
  assert.equal(calls.length, 0);

  const h = capture();
  assert.equal(await run(["--help"], ENV, h.io, fn), 0);
  assert.match(h.out.join("\n"), /agenttrace compare/);
});

test("--markdown prints a table report with a marker, the regressions and the limits", async () => {
  const body = { ...failing, thresholds: { max_pass_rate_drop: 0.05, max_scorer_mean_drop: 0.1 } };
  const { fn } = fakeFetch(200, body);
  const c = capture();
  const code = await run(["compare", "--base", "12", "--head", "13", "--markdown"], ENV, c.io, fn);
  assert.equal(code, 1);
  const text = c.out.join("\n");
  assert.ok(text.startsWith("<!-- agenttrace-eval -->"));
  assert.match(text, /:x: quality regression/);
  assert.match(text, /\| Pass rate \| 85\.7% \| 66\.7% \| -19\.0 pts \|/);
  assert.match(text, /\| retrieval_chunk \(mean\) \| 0\.8125 \| 0\.5625 \| -0\.25 \|/);
  assert.match(text, /Why this failed/);
  assert.match(text, /`a05`/);
  assert.match(text, /wanted auth\.js, kept: nothing/);
  assert.match(text, /Limits: pass rate may drop at most 5\.0 pts/);
  assert.ok(!text.includes("at_secretkey123"));
});

test("--markdown for a passing result says so and has no failure section", async () => {
  const { fn } = fakeFetch(200, passing);
  const c = capture();
  const code = await run(["compare", "--base", "13", "--head", "12", "--markdown"], ENV, c.io, fn);
  assert.equal(code, 0);
  const text = c.out.join("\n");
  assert.match(text, /:white_check_mark: no quality regression/);
  assert.ok(!text.includes("Why this failed"));
  assert.match(text, /Improved: `a05`/);
});

test("--markdown escapes pipe characters so tables do not break", async () => {
  const body = {
    ...failing,
    regressions: [
      {
        key: "a05",
        head_missing: false,
        head_error: null,
        failed_scorers: [{ scorer: "retrieval_chunk", score: 0, reason: "kept: a | b" }],
      },
    ],
  };
  const { fn } = fakeFetch(200, body);
  const c = capture();
  await run(["compare", "--base", "12", "--head", "13", "--markdown"], ENV, c.io, fn);
  assert.match(c.out.join("\n"), /kept: a \\\| b/);
});

test("--json and --markdown together are rejected", async () => {
  const { fn, calls } = fakeFetch(200, passing);
  const c = capture();
  assert.equal(await run(["compare", "--base", "1", "--head", "2", "--json", "--markdown"], ENV, c.io, fn), 2);
  assert.equal(calls.length, 0);
});