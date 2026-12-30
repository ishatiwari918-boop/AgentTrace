// Creates a small dataset and two eval runs (baseline and a worse change) for the dashboard.
// Usage: set AGENTTRACE_API_KEY, then run: node examples/seed-eval-demo.mjs
const key = process.env.AGENTTRACE_API_KEY;
const base = process.env.AGENTTRACE_URL ?? "http://localhost:4000";
if (!key) {
  console.error("Set AGENTTRACE_API_KEY first.");
  process.exit(1);
}

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

const items = [
  { key: "q1", input: "Where is login handled?", expected: { contains: ["auth"] } },
  { key: "q2", input: "How are files chunked?", expected: { contains: ["chunk"] } },
  { key: "q3", input: "Which model answers questions?", expected: { contains: ["llm"] } },
  { key: "q4", input: "How does routing work?", expected: { contains: ["router"] } },
  { key: "q5", input: "Where is caching done?", expected: { contains: ["cache"] } },
  { key: "q6", input: "What is the capital of France?", expected: { contains: ["refuse"] } },
];

await call("PUT", "/v1/eval/datasets/demo-qa/items", { items });

async function makeRun(label, failKeys) {
  const run = await call("POST", "/v1/eval/runs", {
    dataset: "demo-qa",
    label,
    config: { model: "demo-model" },
  });
  const results = items.map((it, i) => {
    const fail = failKeys.includes(it.key);
    return {
      key: it.key,
      output: { answer: fail ? "Sorry, I could not find that." : `The answer is in the ${it.expected.contains[0]} code.` },
      scores: {
        contains: {
          score: fail ? 0 : 1,
          passed: !fail,
          reason: fail ? `missing: ${it.expected.contains[0]}` : undefined,
        },
        retrieval_chunk: { score: fail ? 0.3 : 1, passed: !fail },
      },
      latency_ms: 700 + i * 90,
      cost_usd: 0.0004,
    };
  });
  await call("POST", `/v1/eval/runs/${run.run_id}/results`, { results });
  const done = await call("POST", `/v1/eval/runs/${run.run_id}/finish`);
  console.log(`run ${run.run_id} (${label}): pass rate ${(done.summary.pass_rate * 100).toFixed(1)}%`);
}

await makeRun("baseline", ["q6"]);
await makeRun("change", ["q2", "q4", "q6"]);