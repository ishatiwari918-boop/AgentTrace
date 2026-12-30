import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { listEvalRuns } from "./api";
import type { EvalRun } from "./api";
import { fmtCost, fmtDuration, fmtPct, fmtTime } from "./format";
import ProjectNav from "./ProjectNav";

export default function EvalsPage() {
  const { id = "" } = useParams();
  const [runs, setRuns] = useState<EvalRun[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    listEvalRuns(id)
      .then((r) => {
        if (!cancelled) setRuns(r.runs);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load runs");
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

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