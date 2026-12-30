import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { listEvalRuns } from "./api";
import type { EvalRun } from "./api";
import { fmtCost, fmtDuration, fmtPct, fmtTime } from "./format";
import ProjectNav from "./ProjectNav";

export default function EvalsPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const [runs, setRuns] = useState<EvalRun[] | null>(null);
  const [error, setError] = useState("");
  const [base, setBase] = useState("");
  const [head, setHead] = useState("");
  const [strict, setStrict] = useState(false);

  useEffect(() => {
    let cancelled = false;
    listEvalRuns(id)
      .then((r) => {
        if (cancelled) return;
        setRuns(r.runs);
        const finished = r.runs.filter((x) => x.status === "finished");
        setHead(finished[0] ? String(finished[0].id) : "");
        setBase(finished[1] ? String(finished[1].id) : "");
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load runs");
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const finished = (runs ?? []).filter((r) => r.status === "finished");
  const optionText = (r: EvalRun) => `#${r.id} ${r.label ?? ""} (${r.dataset})`;

  function goCompare() {
    const q = new URLSearchParams({ base, head });
    if (strict) q.set("max_regressions", "0");
    navigate(`/projects/${id}/evals/compare?${q.toString()}`);
  }

  return (
    <div>
      <ProjectNav id={id} />
      <h2>Eval runs</h2>

      {error && <div className="error">{error}</div>}
      {runs === null && !error && <p className="muted">Loading...</p>}
      {runs !== null && runs.length === 0 && (
        <p className="muted">
          No eval runs yet. Run <code>evaluate()</code> from the SDK with an API key of this project.
        </p>
      )}

      {finished.length >= 2 && (
        <div className="compare-bar">
          <strong>Compare runs</strong>
          <label>
            Base (before)
            <select value={base} onChange={(e) => setBase(e.target.value)}>
              {finished.map((r) => (
                <option key={r.id} value={r.id}>
                  {optionText(r)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Head (after)
            <select value={head} onChange={(e) => setHead(e.target.value)}>
              {finished.map((r) => (
                <option key={r.id} value={r.id}>
                  {optionText(r)}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={strict} onChange={(e) => setStrict(e.target.checked)} />
            Fail on any regression
          </label>
          <button onClick={goCompare} disabled={!base || !head || base === head}>
            Compare
          </button>
        </div>
      )}

      {runs !== null && runs.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Run</th>
              <th>Label</th>
              <th>Dataset</th>
              <th>Status</th>
              <th>Pass rate</th>
              <th>Items</th>
              <th>p95 latency</th>
              <th>Cost</th>
              <th>Started</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => {
              const s = r.summary;
              return (
                <tr key={r.id}>
                  <td>
                    <Link to={`/projects/${id}/evals/${r.id}`}>#{r.id}</Link>
                  </td>
                  <td>{r.label ?? <span className="muted">-</span>}</td>
                  <td>{r.dataset}</td>
                  <td>
                    <span className={`badge ${r.status === "finished" ? "ok" : "warn"}`}>
                      {r.status}
                    </span>
                  </td>
                  <td>{s ? fmtPct(s.pass_rate) : "-"}</td>
                  <td>{s ? `${s.items_completed}/${s.items_expected}` : "-"}</td>
                  <td>{s?.latency_ms?.p95 != null ? fmtDuration(s.latency_ms.p95) : "-"}</td>
                  <td>{s?.cost_usd != null ? fmtCost(s.cost_usd) : "-"}</td>
                  <td>{fmtTime(r.started_at)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}