import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getTrace } from "./api";
import type { SpanRow, TraceDetail } from "./api";
import { fmtCost, fmtDuration, fmtTime } from "./format";

function pretty(value: unknown): string {
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function kindClass(kind: string | null): string {
  return "kind-" + (kind ?? "other").toLowerCase().replace(/[^a-z0-9_-]/g, "");
}

export default function TracePage() {
  const { id = "", traceId = "" } = useParams();
  const [data, setData] = useState<TraceDetail | null>(null);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    getTrace(id, traceId)
      .then((r) => {
        if (cancelled) return;
        setData(r);
        setSelectedId(r.spans[0]?.span_id ?? null);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load trace");
      });
    return () => {
      cancelled = true;
    };
  }, [id, traceId]);

  const back = (
    <p>
            <Link to={`/projects/${id}/traces`} className="muted">
        &larr; Traces
      </Link>
    </p>
  );

  if (error) {
    return (
      <div>
        {back}
        <div className="error">{error}</div>
      </div>
    );
  }
  if (!data) {
    return (
      <div>
        {back}
        <p className="muted">Loading...</p>
      </div>
    );
  }

  const { trace, spans } = data;
  const total = Math.max(Number(trace.duration_ms), 1);
  const selected: SpanRow | undefined = spans.find((s) => s.span_id === selectedId);
  const hasMetadata = selected?.metadata && Object.keys(selected.metadata).length > 0;

  return (
    <div>
      {back}
      <h2>{spans[0]?.name ?? "Trace"}</h2>
      <p className="muted">
        {fmtTime(trace.start_time)} · <code>{trace.trace_id}</code>
      </p>

      <div className="stat-row">
        <div className="stat">
          <span className="muted">Duration</span>
          <strong>{fmtDuration(trace.duration_ms)}</strong>
        </div>
        <div className="stat">
          <span className="muted">Spans</span>
          <strong>{trace.span_count}</strong>
        </div>
        <div className="stat">
          <span className="muted">Errors</span>
          <strong>{trace.error_count}</strong>
        </div>
        <div className="stat">
          <span className="muted">Tokens</span>
          <strong>{Number(trace.tokens).toLocaleString()}</strong>
        </div>
        <div className="stat">
          <span className="muted">Cost</span>
          <strong>{fmtCost(trace.cost_usd)}</strong>
        </div>
      </div>

      {trace.truncated && (
        <div className="error">This trace has more than 5,000 spans. Only the first 5,000 are shown.</div>
      )}

      <div className="waterfall">
        <div className="wf-row wf-head">
          <div>Span</div>
          <div className="wf-axis">
            <span>0</span>
            <span>{fmtDuration(total)}</span>
          </div>
          <div className="wf-dur">Time</div>
        </div>
        {spans.map((s) => {
          const left = Math.min((Number(s.offset_ms) / total) * 100, 99.5);
          const width = Math.max(Math.min((Number(s.duration_ms) / total) * 100, 100 - left), 0.5);
          return (
            <div
              key={s.span_id}
              className={`wf-row ${s.span_id === selectedId ? "selected" : ""}`}
              onClick={() => setSelectedId(s.span_id)}
            >
              <div className="wf-name" style={{ paddingLeft: s.depth * 16 }}>
                {s.name}
              </div>
              <div className="wf-track">
                <div
                  className={`wf-bar ${kindClass(s.kind)} ${s.status === "error" ? "err" : ""}`}
                  style={{ left: `${left}%`, width: `${width}%` }}
                />
              </div>
              <div className="wf-dur">{fmtDuration(s.duration_ms)}</div>
            </div>
          );
        })}
      </div>

      {selected && (
        <div className="detail">
          <h3>{selected.name}</h3>
          <div className="detail-grid">
            <span className="muted">Kind</span>
            <span>{selected.kind ?? "-"}</span>
            <span className="muted">Status</span>
            <span>{selected.status ?? "-"}</span>
            <span className="muted">Started at</span>
            <span>+{fmtDuration(selected.offset_ms)}</span>
            <span className="muted">Duration</span>
            <span>{fmtDuration(selected.duration_ms)}</span>
            {selected.model && (
              <>
                <span className="muted">Model</span>
                <span>{selected.model}</span>
              </>
            )}
            {(selected.tokens_in !== null || selected.tokens_out !== null) && (
              <>
                <span className="muted">Tokens</span>
                <span>
                  {selected.tokens_in ?? 0} in / {selected.tokens_out ?? 0} out
                </span>
              </>
            )}
            {selected.cost_usd !== null && Number(selected.cost_usd) > 0 && (
              <>
                <span className="muted">Cost</span>
                <span>{fmtCost(selected.cost_usd)}</span>
              </>
            )}
          </div>

          {selected.error && <div className="error">{selected.error}</div>}

          {selected.input !== null && selected.input !== undefined && (
            <>
              <h4>Input</h4>
              <pre>{pretty(selected.input)}</pre>
            </>
          )}
          {selected.output !== null && selected.output !== undefined && (
            <>
              <h4>Output</h4>
              <pre>{pretty(selected.output)}</pre>
            </>
          )}
          {hasMetadata && (
            <>
              <h4>Metadata</h4>
              <pre>{pretty(selected.metadata)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}