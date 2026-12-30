import { useEffect, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { compareEvalRuns } from "./api";
import type { CompareResponse } from "./api";
import { fmtCost, fmtDuration, fmtPct, fmtSigned } from "./format";

// "good" direction: higher is better (pass rate, scores) or lower is better (latency, cost)
function tone(value: number | null, higherIsBetter: boolean): string {
  if (value === null || value === 0) return "";
  return (value > 0) === higherIsBetter ? "pos" : "neg";
}

export default function ComparePage() {
  const { id = "" } = useParams();
  const [params] = useSearchParams();
  const base = params.get("base") ?? "";
  const head = params.get("head") ?? "";
  const maxReg = params.get("max_regressions") ?? "";

  const [data, setData] = useState<CompareResponse | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    compareEvalRuns(id, base, head, maxReg)
      .then((r) => {
        if (!cancelled) setData(r);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not compare");
      });
    return () => {
      cancelled = true;
    };
  }, [id, base, head, maxReg]);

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
  if (!data) {
    return (
      <div>
        {back}
        <p className="muted">Comparing...</p>
      </div>
    );
  }

  const failed = data.verdict === "fail";
  const label = (r: { id: number; label: string | null }) => `#${r.id}${r.label ? ` ${r.label}` : ""}`;

  return (
    <div>
      {back}
      <h2>
        Compare {label(data.base)} &rarr; {label(data.head)}
      </h2>
      <p className="muted">Dataset {data.dataset}</p>

      <div className={`verdict ${failed ? "fail" : "pass"}`}>
        <strong>{failed ? "FAIL: quality regression" : "PASS: no quality regression"}</strong>
        {data.reasons.length > 0 && (
          <ul>
            {data.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
      </div>

      <div className="stat-row">
        <div className="stat">
          <span className="muted">Pass rate</span>
          <strong>
            {fmtPct(data.pass_rate.base)} &rarr; {fmtPct(data.pass_rate.head)}
          </strong>
          <span className={tone(data.pass_rate.delta, true)}>
            {fmtSigned(data.pass_rate.delta === null ? null : data.pass_rate.delta * 100, 1, " pts")}
          </span>
        </div>
        <div className="stat">
          <span className="muted">Regressed</span>
          <strong>{data.items.regressed}</strong>
        </div>
        <div className="stat">
          <span className="muted">Improved</span>
          <strong>{data.items.improved}</strong>
        </div>
        <div className="stat">
          <span className="muted">Unchanged</span>
          <strong>
            {data.items.unchanged_pass} pass / {data.items.unchanged_fail} fail
          </strong>
        </div>
      </div>

      <h3>Scorers</h3>
      <table>
        <thead>
          <tr>
            <th>Scorer</th>
            <th>Base mean</th>
            <th>Head mean</th>
            <th>Change</th>
          </tr>
        </thead>
        <tbody>
          {Object.entries(data.scorers).map(([name, d]) => (
            <tr key={name}>
              <td>{name}</td>
              <td>{d.base === null ? "-" : Number(d.base).toFixed(3)}</td>
              <td>{d.head === null ? "missing" : Number(d.head).toFixed(3)}</td>
              <td className={tone(d.delta, true)}>{fmtSigned(d.delta, 3)}</td>
            </tr>
          ))}
          <tr>
            <td>p95 latency</td>
            <td>{data.latency_p95_ms.base === null ? "-" : fmtDuration(data.latency_p95_ms.base)}</td>
            <td>{data.latency_p95_ms.head === null ? "-" : fmtDuration(data.latency_p95_ms.head)}</td>
            <td className={tone(data.latency_p95_ms.change_pct, false)}>
              {fmtSigned(data.latency_p95_ms.change_pct, 1, "%")}
            </td>
          </tr>
          <tr>
            <td>total cost</td>
            <td>{data.cost_usd.base === null ? "-" : fmtCost(data.cost_usd.base)}</td>
            <td>{data.cost_usd.head === null ? "-" : fmtCost(data.cost_usd.head)}</td>
            <td className={tone(data.cost_usd.change_pct, false)}>
              {fmtSigned(data.cost_usd.change_pct, 1, "%")}
            </td>
          </tr>
        </tbody>
      </table>

      <h3>Regressed items ({data.items.regressed})</h3>
      {data.regressions.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Item</th>
              <th>What failed</th>
            </tr>
          </thead>
          <tbody>
            {data.regressions.map((r) => (
              <tr key={r.key}>
                <td>{r.key}</td>
                <td>
                  {r.head_missing && <span className="badge bad gap">no result in head run</span>}
                  {r.head_error && <span className="badge bad gap">error: {r.head_error}</span>}
                  {r.failed_scorers.map((f) => (
                    <div key={f.scorer}>
                      <span className="badge bad gap">{f.scorer}</span>
                      {f.reason ?? ""}
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Improved items ({data.items.improved})</h3>
      {data.improvements.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <p>
          {data.improvements.map((r) => (
            <span key={r.key} className="badge ok gap">
              {r.key}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}