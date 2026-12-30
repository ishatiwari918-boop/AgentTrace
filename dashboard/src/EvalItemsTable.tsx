import { Fragment, useState } from "react";
import { Link } from "react-router-dom";
import type { EvalResult } from "./api";
import { fmtCost, fmtDuration } from "./format";

function itemPassed(r: EvalResult): boolean {
  if (r.error) return false;
  const scores = Object.values(r.scores ?? {});
  return scores.length > 0 && scores.every((s) => s.passed);
}

function pretty(value: unknown): string {
  if (value === null || value === undefined) return "";
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export default function EvalItemsTable({
  projectId,
  results,
  missing,
}: {
  projectId: string;
  results: EvalResult[];
  missing: number;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [onlyFailed, setOnlyFailed] = useState(false);
  const shown = onlyFailed ? results.filter((r) => !itemPassed(r)) : results;

  return (
    <div>
      <div className="toolbar">
        <h3>Items</h3>
        <label className="check">
          <input type="checkbox" checked={onlyFailed} onChange={(e) => setOnlyFailed(e.target.checked)} />
          Only failed
        </label>
      </div>
      {missing > 0 && (
        <p className="muted">{missing} dataset item(s) have no result and count as failed.</p>
      )}

      <table>
        <thead>
          <tr>
            <th>Item</th>
            <th>Result</th>
            <th>Scores</th>
            <th>Latency</th>
            <th>Cost</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const ok = itemPassed(r);
            return (
              <Fragment key={r.key}>
                <tr className="clickable" onClick={() => setOpen(open === r.key ? null : r.key)}>
                  <td>{r.key}</td>
                  <td>
                    <span className={`badge ${ok ? "ok" : "bad"}`}>{ok ? "pass" : "fail"}</span>
                  </td>
                  <td>
                    {Object.entries(r.scores ?? {}).map(([name, sc]) => (
                      <span key={name} className={`badge ${sc.passed ? "ok" : "bad"} gap`}>
                        {name} {Number(sc.score).toFixed(2)}
                      </span>
                    ))}
                  </td>
                  <td>{r.latency_ms != null ? fmtDuration(r.latency_ms) : "-"}</td>
                  <td>{r.cost_usd != null ? fmtCost(r.cost_usd) : "-"}</td>
                </tr>
                {open === r.key && (
                  <tr>
                    <td colSpan={5}>
                      <div className="detail">
                        {r.error && <div className="error">{r.error}</div>}
                        {Object.entries(r.scores ?? {})
                          .filter(([, sc]) => sc.reason)
                          .map(([name, sc]) => (
                            <p key={name}>
                              <strong>{name}:</strong> {sc.reason}
                            </p>
                          ))}
                        {r.output !== null && r.output !== undefined && (
                          <>
                            <h4>Output</h4>
                            <pre>{pretty(r.output)}</pre>
                          </>
                        )}
                        {r.trace_id && (
                          <p>
                            <Link to={`/projects/${projectId}/traces/${encodeURIComponent(r.trace_id)}`}>
                              Open trace
                            </Link>
                          </p>
                        )}
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}