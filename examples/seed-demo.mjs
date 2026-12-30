// Sends fake traces to an AgentTrace project so the dashboard has data to show.
// Usage: set AGENTTRACE_API_KEY, then run: node examples/seed-demo.mjs
const key = process.env.AGENTTRACE_API_KEY;
const base = process.env.AGENTTRACE_URL ?? "http://localhost:4000";
if (!key) {
  console.error("Set AGENTTRACE_API_KEY first.");
  process.exit(1);
}

const rand = (a, b) => a + Math.random() * (b - a);
const now = Date.now();
const run = now.toString(36);
const names = ["answer-question", "answer-question", "answer-question", "summarize-file"];
const spans = [];

for (let i = 0; i < 40; i++) {
  const traceId = `seed_${run}_${i}`;
  const start = now - Math.floor(rand(0, 3 * 24 * 3600 * 1000));
  const retrieveMs = Math.round(rand(40, 200));
  const llmMs = Math.round(rand(400, 1800));
  const failed = Math.random() < 0.15;
  const tokensIn = Math.round(rand(300, 2500));
  const tokensOut = failed ? 0 : Math.round(rand(50, 600));
  const iso = (ms) => new Date(ms).toISOString();

  const retrieveStart = start + 5;
  const retrieveEnd = retrieveStart + retrieveMs;
  const llmStart = retrieveEnd + 5;
  const llmEnd = llmStart + llmMs;
  const rootEnd = llmEnd + 5;

  spans.push({
    trace_id: traceId,
    span_id: `${traceId}_root`,
    name: names[i % names.length],
    kind: "chain",
    start_time: iso(start),
    end_time: iso(rootEnd),
    status: failed ? "error" : "ok",
    input: { question: `Demo question ${i}` },
  });
  spans.push({
    trace_id: traceId,
    span_id: `${traceId}_retrieve`,
    parent_id: `${traceId}_root`,
    name: "retrieve-chunks",
    kind: "retriever",
    start_time: iso(retrieveStart),
    end_time: iso(retrieveEnd),
    status: "ok",
    output: { chunks: 3 },
  });
  spans.push({
    trace_id: traceId,
    span_id: `${traceId}_llm`,
    parent_id: `${traceId}_root`,
    name: "llm-call",
    kind: "llm",
    model: "demo-model",
    start_time: iso(llmStart),
    end_time: iso(llmEnd),
    status: failed ? "error" : "ok",
    error: failed ? "Demo error: rate limit exceeded" : undefined,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cost_usd: Number((tokensIn * 0.0000005 + tokensOut * 0.0000015).toFixed(6)),
  });
}

for (let i = 0; i < spans.length; i += 100) {
  const batch = spans.slice(i, i + 100);
  const res = await fetch(`${base}/v1/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ spans: batch }),
  });
  console.log(`batch ${i / 100 + 1}: HTTP ${res.status}`, await res.text());
}