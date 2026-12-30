const BASE = import.meta.env.VITE_API_URL ?? "http://localhost:4000";
const TOKEN_KEY = "agenttrace_token";

export type User = { id: string | number; email: string };

export function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function saveToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // storage blocked: login lasts until the page is closed
  }
}

export function clearToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const token = getToken();
  if (token) headers["Authorization"] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Cannot reach the server. Is the API running?");
  }

  if (res.status === 204) return undefined as T;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export function register(email: string, password: string) {
  return request<User>("/v1/auth/register", "POST", { email, password });
}

export async function login(email: string, password: string): Promise<User> {
  const data = await request<{ token: string; user: User }>("/v1/auth/login", "POST", {
    email,
    password,
  });
  saveToken(data.token);
  return data.user;
}

export function getMe() {
  return request<User>("/v1/me");
}

export type Project = {
  id: string | number;
  name: string;
  created_at: string;
  active_keys: number;
};

export function listProjects() {
  return request<{ projects: Project[] }>("/v1/projects");
}

export function createProject(name: string) {
  return request<{ project: { id: string | number; name: string }; api_key: string }>(
    "/v1/projects",
    "POST",
    { name },
  );
}

export type TraceRow = {
  trace_id: string;
  name: string;
  start_time: string;
  duration_ms: number;
  span_count: number;
  error_count: number;
  tokens: number;
  cost_usd: number;
};

export type TraceFilters = { status: string; name: string };

export function listTraces(projectId: string, filters: TraceFilters, cursor: string | null) {
  const q = new URLSearchParams({ limit: "25" });
  if (filters.status) q.set("status", filters.status);
  if (filters.name) q.set("name", filters.name);
  if (cursor) q.set("cursor", cursor);
  return request<{ traces: TraceRow[]; next_cursor: string | null }>(
    `/v1/projects/${projectId}/traces?${q.toString()}`,
  );
}

export type SpanRow = {
  span_id: string;
  parent_id: string | null;
  name: string;
  kind: string | null;
  depth: number;
  offset_ms: number;
  duration_ms: number;
  status: string | null;
  error: string | null;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  input: unknown;
  output: unknown;
  metadata: Record<string, unknown> | null;
};

export type TraceInfo = {
  trace_id: string;
  start_time: string;
  end_time: string;
  duration_ms: number;
  span_count: number;
  error_count: number;
  tokens: number;
  cost_usd: number;
  truncated: boolean;
};

export type TraceDetail = { trace: TraceInfo; spans: SpanRow[] };

export function getTrace(projectId: string, traceId: string) {
  return request<TraceDetail>(
    `/v1/projects/${projectId}/traces/${encodeURIComponent(traceId)}`,
  );
}

export type StatsTotals = {
  traces: number;
  error_spans: number;
  avg_ms: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
};

export type StatsDay = StatsTotals & { day: string };

export type Stats = {
  days: number;
  timezone: string;
  totals: StatsTotals;
  series: StatsDay[];
};

export function getStats(projectId: string, days: number) {
  return request<Stats>(`/v1/projects/${projectId}/stats?days=${days}`);
}

export type EvalScorerStat = { mean: number; pass_rate: number; count: number };

export type EvalSummary = {
  items_expected: number;
  items_completed: number;
  items_missing: number;
  items_errored: number;
  pass_rate: number;
  scorers: Record<string, EvalScorerStat>;
  latency_ms: { avg: number | null; p50: number | null; p95: number | null } | null;
  cost_usd: number | null;
};

export type EvalRun = {
  id: number;
  dataset: string;
  label: string | null;
  status: string;
  config: Record<string, unknown> | null;
  summary: EvalSummary | null;
  started_at: string;
  finished_at: string | null;
};

export type ScoreEntry = { score: number; passed: boolean; reason?: string };

export type EvalResult = {
  key: string;
  output: unknown;
  scores: Record<string, ScoreEntry>;
  trace_id: string | null;
  latency_ms: number | null;
  cost_usd: number | null;
  error: string | null;
};

export function listEvalRuns(projectId: string) {
  return request<{ runs: EvalRun[] }>(`/v1/projects/${projectId}/eval/runs`);
}

export function getEvalRun(projectId: string, runId: string) {
  return request<{ run: EvalRun; results: EvalResult[] }>(
    `/v1/projects/${projectId}/eval/runs/${encodeURIComponent(runId)}`,
  );
}

export type CompareRegression = {
  key: string;
  head_missing: boolean;
  head_error: string | null;
  failed_scorers: { scorer: string; score: number | null; reason?: string | null }[];
};

export type Delta = { base: number | null; head: number | null; delta: number | null };
export type Change = { base: number | null; head: number | null; change_pct: number | null };

export type CompareResponse = {
  dataset: string;
  base: { id: number; label: string | null };
  head: { id: number; label: string | null };
  verdict: "pass" | "fail";
  reasons: string[];
  items: {
    total: number;
    regressed: number;
    improved: number;
    unchanged_pass: number;
    unchanged_fail: number;
  };
  regressions: CompareRegression[];
  improvements: { key: string }[];
  pass_rate: Delta;
  scorers: Record<string, Delta>;
  latency_p95_ms: Change;
  cost_usd: Change;
};

export function compareEvalRuns(projectId: string, base: string, head: string, maxRegressions: string) {
  const q = new URLSearchParams({ base, head });
  if (maxRegressions !== "") q.set("max_regressions", maxRegressions);
  return request<CompareResponse>(`/v1/projects/${projectId}/eval/compare?${q.toString()}`);
}