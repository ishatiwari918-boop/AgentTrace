import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { getEvalRun } from "./api";
import type { EvalResult, EvalRun } from "./api";
import { fmtCost, fmtDuration, fmtPct, fmtTime } from "./format";
import EvalItemsTable from "./EvalItemsTable";

export default function EvalRunPage() {
  const { id = "", runId = "" } = useParams();
  const [run, setRun] = useState<EvalRun | null>(null);
  const [results, setResults] = useState<EvalResult[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    getEvalRun(id, runId)
      .then((r) => {
        if (cancelled) return;
        setRun(r.run);
        setResults(r.results);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load run");
      });
    return () => {
      cancelled = true;
    };
  }, [id, runId]);

  const back = (
    <p>
      <Link to={`/projects/${id}/evals`} className="muted">
        &larr; Eval runs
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
  if (!run) {
    return (
      <div>
        {back}
        <p className="muted">Loading...</p>
      </div>
    );
  }

  const s = run.summary;

  return (
    <div>
      {back}
      <h2>
        Run #{run.id} {run.label ? `· ${run.label}` : ""}
      </h2>
      <p className="muted">
        Dataset {run.dataset} · started {fmtTime(run.started_at)} ·{" "}
        <span className={`badge ${run.status === "finished" ? "ok" : "warn"}`}>{run.status}</span>
      </p>

      {s && (
        <>
          <div className="stat-row">
            <div className="stat">
              <span className="muted">Pass rate</span>
              <strong>{fmtPct(s.pass_rate)}</strong>
            </div>
            <div className="stat">
              <span className="muted">Items done</span>
              <strong>
                {s.items_completed}/{s.items_expected}
              </strong>
            </div>
            <div className="stat">
              <span className="muted">Errored</span>
              <strong>{s.items_errored}</strong>
            </div>
            <div className="stat">
              <span className="muted">p95 latency</span>
              <strong>{s.latency_ms?.p95 != null ? fmtDuration(s.latency_ms.p95) : "-"}</strong>
            </div>
            <div className="stat">
              <span className="muted">Cost</span>
              <strong>{s.cost_usd != null ? fmtCost(s.cost_usd) : "-"}</strong>
            </div>
          </div>

          {Object.keys(s.scorers ?? {}).length > 0 && (
            <>
              <h3>Scorers</h3>
              <table>
                <thead>
                  <tr>
                    <th>Scorer</th>
                    <th>Mean score</th>
                    <th>Pass rate</th>
                    <th>Items scored</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(s.scorers).map(([name, st]) => (
                    <tr key={name}>
                      <td>{name}</td>
                      <td>{Number(st.mean).toFixed(3)}</td>
                      <td>{fmtPct(st.pass_rate)}</td>
                      <td>{st.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}

      <EvalItemsTable projectId={id} results={results} missing={s?.items_missing ?? 0} />
    </div>
  );
}