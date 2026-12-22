const CHUNK = 500;

const COLUMNS = [
  "project_id", "trace_id", "span_id", "parent_id", "name", "kind", "start_time", "end_time",
  "input", "output", "model", "tokens_in", "tokens_out", "cost_usd", "status", "error", "metadata",
];

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

type Db = { query: (text: string, values?: any[]) => Promise<any> };

function spanValues(projectId: number, s: any): unknown[] {
  return [
    projectId,
    s.trace_id,
    s.span_id,
    s.parent_id ?? null,
    s.name,
    s.kind ?? "chain",
    s.start_time,
    s.end_time,
    json(s.input),
    json(s.output),
    s.model ?? null,
    s.tokens_in ?? null,
    s.tokens_out ?? null,
    s.cost_usd ?? null,
    s.status ?? "ok",
    s.error ?? null,
    json(s.metadata ?? {}),
  ];
}

export async function insertSpans(db: Db, projectId: number, spans: any[]): Promise<number> {
  let saved = 0;
  for (let i = 0; i < spans.length; i += CHUNK) {
    const chunk = spans.slice(i, i + CHUNK);
    const params: unknown[] = [];
    const rows: string[] = [];
    for (const s of chunk) {
      const base = params.length;
      params.push(...spanValues(projectId, s));
      rows.push("(" + COLUMNS.map((_, k) => `$${base + k + 1}`).join(",") + ")");
    }
    const result = await db.query(
      `INSERT INTO spans (${COLUMNS.join(", ")})
       VALUES ${rows.join(",")}
       ON CONFLICT (project_id, span_id) DO NOTHING`,
      params
    );
    saved += result.rowCount ?? 0;
  }
  return saved;
}