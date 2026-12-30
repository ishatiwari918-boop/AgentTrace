import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { listTraces } from "./api";
import type { TraceFilters, TraceRow } from "./api";
import { fmtCost, fmtDuration, fmtTime } from "./format";

export default function ProjectPage() {
  const { id = "" } = useParams();
  const [filters, setFilters] = useState<TraceFilters>({ status: "", name: "" });
  const [statusInput, setStatusInput] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [traces, setTraces] = useState<TraceRow[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);

  // Load the first page whenever the project or the filters change.
  useEffect(() => {
    let cancelled = false;
    listTraces(id, filters, null)
      .then((r) => {
        if (cancelled) return;
        setError("");
        setTraces(r.traces);
        setNextCursor(r.next_cursor);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load traces");
      });
    return () => {
      cancelled = true;
    };
  }, [id, filters]);

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setTraces(null);
    setFilters({ status: statusInput, name: nameInput.trim() });
  }

  async function loadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    try {
      const r = await listTraces(id, filters, nextCursor);
      setTraces((prev) => [...(prev ?? []), ...r.traces]);
      setNextCursor(r.next_cursor);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load more");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <div>
      <p>
        <Link to="/" className="muted">
          &larr; Projects
        </Link>
      </p>
      <h2>Traces</h2>

      <form className="inline-form" onSubmit={applyFilters}>
        <select value={statusInput} onChange={(e) => setStatusInput(e.target.value)}>
          <option value="">All traces</option>
          <option value="ok">Only OK</option>
          <option value="error">Only with errors</option>
        </select>
        <input
          value={nameInput}
          onChange={(e) => setNameInput(e.target.value)}
          placeholder="Trace name (exact), e.g. answer-question"
        />
        <button type="submit">Apply</button>
      </form>

      {error && <div className="error">{error}</div>}
      {traces === null && !error && <p className="muted">Loading...</p>}
      {traces !== null && traces.length === 0 && (
        <p className="muted">No traces found for these filters.</p>
      )}

      {traces !== null && traces.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Started</th>
              <th>Duration</th>
              <th>Spans</th>
              <th>Errors</th>
              <th>Tokens</th>
              <th>Cost</th>
            </tr>
          </thead>
          <tbody>
            {traces.map((t) => (
              <tr key={t.trace_id}>
                <td>
                  <Link to={`/projects/${id}/traces/${encodeURIComponent(t.trace_id)}`}>
                    {t.name}
                  </Link>
                </td>
                <td>{fmtTime(t.start_time)}</td>
                <td>{fmtDuration(t.duration_ms)}</td>
                <td>{t.span_count}</td>
                <td>
                  {t.error_count > 0 ? (
                    <span className="badge bad">{t.error_count}</span>
                  ) : (
                    <span className="muted">0</span>
                  )}
                </td>
                <td>{Number(t.tokens).toLocaleString()}</td>
                <td>{fmtCost(t.cost_usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {nextCursor && (
        <p>
          <button onClick={loadMore} disabled={loadingMore}>
            {loadingMore ? "Loading..." : "Load more"}
          </button>
        </p>
      )}
    </div>
  );
}