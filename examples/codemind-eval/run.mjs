import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluate, scorer } from "../../sdk/src/index.ts";
import { apiKey, baseUrl } from "./config.mjs";

// Usage: npx tsx ..\examples\codemind-eval\run.mjs [baseline|degraded|retrieval|retrieval-degraded]
//   baseline / degraded:             full pipeline, uses the Groq model (about 42 requests per run)
//   retrieval / retrieval-degraded:  search + corrective filter only, no model calls
const MODES = ["baseline", "degraded", "retrieval", "retrieval-degraded"];
const mode = MODES.includes(process.argv[2]) ? process.argv[2] : "baseline";
const degraded = mode.endsWith("degraded");
const retrievalOnly = mode.startsWith("retrieval");
const folder = process.env.CODEMIND_DIR ?? "C:\\dev\\codemind-snapshot";

const slash = (p) => String(p).replace(/\\/g, "/");
const base = (p) => slash(p).split("/").pop();
const pad = (n) => String(n).padStart(2, "0");

// CodeMind reads its .env from the current folder, so work from there.
process.chdir(folder);
const load = (file) => import(pathToFileURL(path.join(folder, file)).href);
const { buildIndex, answerQuestion } = await load("pipeline.js");
const { search } = await load("search.js");
const { filterChunks } = await load("corrective.js");
const { answerable, unanswerable } = await load("eval/questions.js");

// ---- the index to test --------------------------------------------------
const allChunks = await buildIndex(folder);
// Leave eval/ out of the index: it contains the questions themselves.
let chunks = allChunks.filter((c) => !/(^|\/)eval\//.test(slash(c.file)));
if (degraded) {
  // Simulates a bad change to the ignore list that silently drops three files.
  const DROPPED = new Set(["router.js", "auth.js", "cache.js"]);
  chunks = chunks.filter((c) => !DROPPED.has(base(c.file)));
}
console.log(`Mode: ${mode} | chunks indexed: ${chunks.length}`);
const getChunks = async () => chunks;

// ---- the dataset (built from CodeMind's own eval/questions.js) -----------
const items = [
  ...answerable.map((q, i) => ({
    key: `a${pad(i + 1)}`,
    input: q.question,
    expected: { answerable: true, file: q.file, names: q.names },
    metadata: { type: "answerable" },
  })),
  ...unanswerable.map((q, i) => ({
    key: `u${pad(i + 1)}`,
    input: q,
    expected: { answerable: false },
    metadata: { type: "unanswerable" },
  })),
];

// ---- scorers -----------------------------------------------------------------
const retrievalChunk = scorer("retrieval_chunk", ({ output, expected }) => {
  if (!expected?.file) return null;
  const sources = Array.isArray(output?.sources) ? output.sources : [];
  const hit = sources.some(
    (s) =>
      base(s.file) === expected.file &&
      (!expected.names || expected.names.some((n) => s.name === n || String(s.name).startsWith(n + " ")))
  );
  const got = sources.slice(0, 4).map((s) => `${base(s.file)}[${s.name}]`).join(", ") || "nothing";
  return {
    score: hit ? 1 : 0,
    passed: hit,
    reason: hit ? undefined : `wanted ${expected.file}, kept: ${got}`,
  };
});

const namesFunction = scorer("names_function", ({ output, expected }) => {
  if (!expected?.names?.length) return null;
  const text = String(output?.answer ?? "").toLowerCase();
  const found = expected.names.some((n) => text.includes(n.toLowerCase()));
  return {
    score: found ? 1 : 0,
    passed: found,
    reason: found ? undefined : `answer does not mention ${expected.names.join(" or ")}`,
  };
});

const refusalBehavior = scorer("refusal_behavior", ({ output, expected }) => {
  const refused = String(output?.answer ?? "").toLowerCase().includes("could not find");
  if (expected?.answerable === false) {
    return {
      score: refused ? 1 : 0,
      passed: refused,
      reason: refused ? undefined : "answered a question the codebase cannot answer",
    };
  }
  if (expected?.answerable === true) {
    return {
      score: refused ? 0 : 1,
      passed: !refused,
      reason: refused ? "refused a question the codebase can answer" : undefined,
    };
  }
  return null;
});

// ---- tasks -------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Groq's free tier allows about 7,000 input tokens per minute, and one question uses 2,000 to 3,000.
// When Groq says "try again in N s", wait that long and retry. Other errors are NOT retried.
async function withRateLimitRetry(fn, attempts = 8) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const msg = String(err?.message ?? err);
      if (i >= attempts || !/rate limit/i.test(msg)) throw err;
      const m = msg.match(/try again in ([\d.]+)s/i);
      const waitMs = Math.ceil((m ? Number(m[1]) : 10) * 1000) + 1000;
      process.stderr.write(`  (rate limited, waiting ${Math.round(waitMs / 1000)}s)\n`);
      await sleep(waitMs);
    }
  }
}

const fullTask = async (question) => {
  const realLog = console.log;
  console.log = () => {}; // CodeMind prints a lot per question; keep our output readable
  try {
    const result = await withRateLimitRetry(() => answerQuestion(question, getChunks));
    return {
      route: result.route,
      answer: result.answer,
      sources: result.sources.map((c) => ({ file: c.file, name: c.name })),
    };
  } finally {
    console.log = realLog;
  }
};

// Same search and filter as the pipeline, but with no router and no model call.
// If the filter keeps nothing, the real pipeline would answer "I could not find this in the codebase."
const retrievalTask = async (question) => {
  const realLog = console.log;
  console.log = () => {};
  try {
    const found = await search(chunks, question, 3);
    const { kept } = filterChunks(found);
    return {
      route: "retrieval-only",
      answer: kept.length === 0 ? "I could not find this in the codebase." : "(retrieval only: no answer generated)",
      sources: kept.map((c) => ({ file: c.file, name: c.name })),
    };
  } finally {
    console.log = realLog;
  }
};

await evaluate({
  apiKey,
  baseUrl,
  name: mode,
  dataset: "codemind-qa",
  items,
  task: retrievalOnly ? retrievalTask : fullTask,
  // No latency budget: on the free tier, waiting for the rate limit would be counted as latency.
  // names_function needs a real answer, so it only runs in the full modes.
  scorers: retrievalOnly ? [retrievalChunk, refusalBehavior] : [retrievalChunk, namesFunction, refusalBehavior],
  concurrency: 1, // one question at a time: Groq rate limits, and the log muting above
  config: { mode, chunks: chunks.length, codebase: "codemind-snapshot" },
});