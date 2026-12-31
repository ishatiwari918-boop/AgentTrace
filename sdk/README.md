# @ishatiwari/agenttrace

TypeScript SDK for [AgentTrace](https://github.com/ishatiwari918-boop/agenttrace): trace your LLM app, run evals against a fixed dataset, and fail a pull request when quality drops.

- Zero runtime dependencies, Node 18 or newer.
- Traces are batched and sent in the background, with retries and a bounded queue.
- Evals run in your code, so scorers can use anything you can call.

![A trace waterfall in the AgentTrace dashboard](https://raw.githubusercontent.com/ishatiwari918-boop/agenttrace/main/docs/images/dashboard-trace-detail.png)

You need an AgentTrace server and a project API key (`at_...`). Run the server from the repository (see its README), create a project in the dashboard, and copy the key. It is shown once.

## Install

```
npm install @ishatiwari/agenttrace
```

## Trace your app

```ts
import { AgentTrace } from "@ishatiwari/agenttrace";

const tracer = new AgentTrace({
  apiKey: process.env.AGENTTRACE_API_KEY!,
  baseUrl: "http://localhost:4000", // your AgentTrace server
});

async function answer(question: string) {
  return tracer.trace(
    "answer-question",
    async () => {
      const chunks = await tracer.trace("retrieve-chunks", () => search(question), {
        kind: "retrieval",
      });
      return tracer.llm("generate", () => callModel(question, chunks), {
        input: { question },
      });
    },
    { kind: "chain", input: { question } }
  );
}

await tracer.shutdown(); // send what is still queued before the process exits
```

- `trace(name, fn, { kind, input, metadata })` times `fn` and records a span. Calls made inside `fn` become child spans automatically. If `fn` throws, the span is marked as an error and the error is thrown again to your code.
- `llm(name, fn, { model, input, metadata })` is the same, for model calls. It reads the model, the token counts and the answer text from OpenAI-style and Anthropic-style responses, and estimates the cost.
- Span kinds are `chain`, `llm`, `retrieval` and `tool`.
- Cost is estimated only for models in the price table (two Llama models by default). Add your own prices with `new AgentTrace({ apiKey, pricing: { "my-model": { inPerM: 0.5, outPerM: 1.5 } } })` (USD per million tokens).
- `flush()` sends the queue now. `shutdown()` flushes and stops the timer.

Options: `baseUrl`, `flushIntervalMs`, `maxBatchSize` (default 50, at most 500), `maxQueueSize` (default 10,000), `maxRetries` (default 5), `shutdownTimeoutMs` (default 10,000), `debug`, `pricing`.

## Run an eval

```ts
import { evaluate, contains } from "@ishatiwari/agenttrace";

await evaluate({
  apiKey: process.env.AGENTTRACE_API_KEY!,
  baseUrl: "http://localhost:4000",
  name: "baseline", // the label of this run
  dataset: "qa",
  items: [
    { key: "q1", input: "capital of France?", expected: { contains: ["paris"] } },
    { key: "q2", input: "capital of Italy?", expected: { contains: ["rome"] } },
  ],
  task: async (question) => ({ answer: await myApp(question) }),
  scorers: [contains()],
});
```

Each item has a stable `key`, so the same question is matched across runs. Built-in scorers: `exactMatch`, `contains`, `retrievalHit`, `llmJudge`, `latencyBudget`, `costBudget`. Write your own with `scorer(name, fn)`; return `{ score, passed?, reason? }`, or `null` when the scorer does not apply to an item.

An item passes only if it has no error, at least one score, and every score passed. The pass rate counts every item in the dataset, so an item with no result counts as a failure.

## Compare two runs

```
export AGENTTRACE_API_KEY=at_...
npx @ishatiwari/agenttrace compare --base 12 --head 13
```

On Windows PowerShell, set the key with `$env:AGENTTRACE_API_KEY="at_..."`. The server address comes from `--url` or `AGENTTRACE_URL` (default `http://localhost:4000`). Add `--max-regressions 0` to fail on any item that went from pass to fail, `--json` for machine output, or `--markdown` for a pull request comment. Run `agenttrace --help` for every option.

Exit codes: `0` no regression, `1` regression found, `2` the check itself could not run.

## Block pull requests on regressions

The repository includes a GitHub Action that starts a throwaway AgentTrace server on the CI runner, runs your eval on the base and the head of a pull request, compares them, comments the result on the pull request and fails the check on a regression. See the [action folder](https://github.com/ishatiwari918-boop/agenttrace/tree/main/action).

## Good to know

- Spans carry whatever you pass as `input`, `output` and `metadata`. Do not pass secrets or personal data you do not want stored.
- Spans wait in memory before they are sent. If the process is killed before `flush()` or `shutdown()`, the queued spans are lost.
- When the server cannot be reached, batches are retried with backoff and then dropped. Tracing problems do not throw into your code.

## License

MIT