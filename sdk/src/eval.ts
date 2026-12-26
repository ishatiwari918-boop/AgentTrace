import type { Scorer, ScoreResult } from "./scorers";

export interface DatasetItem {
  key: string;
  input: unknown;
  expected?: unknown;
  metadata?: Record<string, unknown>;
}

export interface TaskContext {
  setTraceId(id: string): void;
  setCost(usd: number): void;
}

export interface EvalClientOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class EvalClient {
  private baseUrl: string;
  private apiKey: string;
  private fetchFn: typeof fetch;

  constructor(opts: EvalClientOptions) {
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? "http://localhost:4000").replace(/\/+$/, "");
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchFn(this.baseUrl + path, {
      method,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`,
        "x-api-key": this.apiKey,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // not JSON, keep the raw text for the error message
    }
    if (!res.ok) {
      const detail = (data && data.error) || text.slice(0, 200);
      throw new Error(`AgentTrace ${method} ${path} failed (${res.status}): ${detail}`);
    }
    return data as T;
  }

  async uploadDataset(name: string, items: DatasetItem[]): Promise<void> {
    for (let i = 0; i < items.length; i += 500) {
      const chunk = items.slice(i, i + 500).map((it) => ({
        key: it.key,
        input: it.input,
        expected: it.expected,
        metadata: it.metadata,
      }));
      await this.request("PUT", `/v1/eval/datasets/${encodeURIComponent(name)}/items`, { items: chunk });
    }
  }

  async getItems(name: string): Promise<DatasetItem[]> {
    const data = await this.request<any>("GET", `/v1/eval/datasets/${encodeURIComponent(name)}/items`);
    const list: any[] = Array.isArray(data) ? data : data?.items ?? [];
    return list.map((it) => ({
      key: String(it.key ?? it.item_key),
      input: it.input,
      expected: it.expected ?? undefined,
      metadata: it.metadata ?? undefined,
    }));
  }

  async createRun(body: { dataset: string; label?: string; config?: unknown }): Promise<{ run_id: number }> {
    return this.request("POST", "/v1/eval/runs", body);
  }

  async postResults(runId: number, results: ResultRow[]): Promise<void> {
    await this.request("POST", `/v1/eval/runs/${runId}/results`, { results });
  }

  async finishRun(runId: number): Promise<any> {
    const data = await this.request<any>("POST", `/v1/eval/runs/${runId}/finish`, {});
    return data?.summary ?? data;
  }
}

export interface ResultRow {
  key: string;
  output?: unknown;
  scores: Record<string, ScoreResult>;
  trace_id?: string;
  latency_ms?: number;
  cost_usd?: number;
  error?: string;
}

export interface EvaluateOptions {
  apiKey: string;
  baseUrl?: string;
  name: string;
  dataset: string;
  task: (input: unknown, ctx: TaskContext) => Promise<unknown> | unknown;
  scorers: Scorer[];
  items?: DatasetItem[]; // optional: upload these items to the dataset first
  concurrency?: number;
  batchSize?: number;
  config?: unknown;
  print?: boolean;
  fetch?: typeof fetch;
}

export interface EvaluateResult {
  runId: number;
  summary: any;
}

function toJson(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

async function runItem(item: DatasetItem, opts: EvaluateOptions): Promise<ResultRow> {
  let traceId: string | undefined;
  let costUsd: number | undefined;
  const ctx: TaskContext = {
    setTraceId(id) {
      traceId = id;
    },
    setCost(usd) {
      if (Number.isFinite(usd) && usd >= 0) costUsd = usd;
    },
  };

  const row: ResultRow = { key: item.key, scores: {} };
  const started = performance.now();
  let output: unknown;
  try {
    output = await opts.task(item.input, ctx);
  } catch (err) {
    row.error = (err instanceof Error ? err.message : String(err)).slice(0, 500);
  }
  const latencyMs = Math.round(performance.now() - started);

  row.latency_ms = latencyMs;
  if (traceId) row.trace_id = traceId;
  if (costUsd !== undefined) row.cost_usd = costUsd;
  if (row.error) return row;

  row.output = toJson(output);
  for (const s of opts.scorers) {
    try {
      const r = await s.score({
        input: item.input,
        output,
        expected: item.expected,
        metadata: item.metadata,
        latencyMs,
        costUsd,
      });
      if (r === null) continue; // not applicable: skipped
      if (!Number.isFinite(r.score)) throw new Error("score is not a number");
      row.scores[s.name] = {
        score: Math.min(1, Math.max(0, r.score)),
        passed: r.passed,
        reason: r.reason,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      row.scores[s.name] = { score: 0, passed: false, reason: `scorer failed: ${msg}`.slice(0, 500) };
    }
  }
  return row;
}

function printSummary(name: string, runId: number, s: any): void {
  const pct = (n: unknown) => (typeof n === "number" ? `${(n * 100).toFixed(1)}%` : "n/a");
  const num = (n: unknown, d = 2) => (typeof n === "number" ? n.toFixed(d) : "n/a");
  console.log("");
  console.log(`Eval run "${name}" (run ${runId})`);
  console.log(`  pass rate : ${pct(s.pass_rate)}  (${s.items_completed}/${s.items_expected} items, ${s.items_errored} errored)`);
  for (const [scorerName, v] of Object.entries<any>(s.scorers ?? {})) {
    console.log(`  ${scorerName.padEnd(16)} mean ${num(v.mean)}  pass ${pct(v.pass_rate)}  (${v.count} scored)`);
  }
  if (s.latency_ms) {
    console.log(`  latency   : p50 ${num(s.latency_ms.p50, 0)} ms, p95 ${num(s.latency_ms.p95, 0)} ms`);
  }
  console.log(`  cost      : $${num(s.cost_usd, 4)}`);
  console.log("");
}

export async function evaluate(opts: EvaluateOptions): Promise<EvaluateResult> {
  const names = opts.scorers.map((s) => s.name);
  if (new Set(names).size !== names.length) {
    throw new Error(`scorer names must be unique, got: ${names.join(", ")}`);
  }
  const print = opts.print !== false;
  const client = new EvalClient({ apiKey: opts.apiKey, baseUrl: opts.baseUrl, fetch: opts.fetch });

  if (opts.items) await client.uploadDataset(opts.dataset, opts.items);
  const items = await client.getItems(opts.dataset);
  if (items.length === 0) throw new Error(`dataset "${opts.dataset}" has no items`);

  const run = await client.createRun({ dataset: opts.dataset, label: opts.name, config: opts.config });

  const rows: ResultRow[] = new Array(items.length);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      rows[i] = await runItem(items[i], opts);
      done++;
      if (print) {
        const r = rows[i];
        const status = r.error ? "error" : Object.values(r.scores).every((x) => x.passed !== false) ? "ok" : "fail";
        console.log(`  [${done}/${items.length}] ${r.key} ${status}`);
      }
    }
  };
  const workers = Math.max(1, Math.min(opts.concurrency ?? 4, items.length));
  await Promise.all(Array.from({ length: workers }, worker));

  const batchSize = Math.max(1, opts.batchSize ?? 100);
  for (let i = 0; i < rows.length; i += batchSize) {
    await client.postResults(run.run_id, rows.slice(i, i + batchSize));
  }
  const summary = await client.finishRun(run.run_id);
  if (print) printSummary(opts.name, run.run_id, summary);
  return { runId: run.run_id, summary };
}