import { useEffect, useState } from "react";
import type { ReactElement } from "react";
import { useParams } from "react-router-dom";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { getStats } from "./api";
import type { Stats } from "./api";
import { fmtCost, fmtDuration } from "./format";
import ProjectNav from "./ProjectNav";

const AXIS = { fill: "#8b93a1", fontSize: 12 };
const TOOLTIP = {
  contentStyle: { background: "#171a21", border: "1px solid #262b36", borderRadius: 6 },
  labelStyle: { color: "#e6e8eb" },
};

function ChartCard({ title, children }: { title: string; children: ReactElement }) {
  return (
    <div className="chart-card">
      <h4>{title}</h4>
      <ResponsiveContainer width="100%" height={220}>
        {children}
      </ResponsiveContainer>
    </div>
  );
}

export default function OverviewPage() {
  const { id = "" } = useParams();
  const [days, setDays] = useState(7);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    getStats(id, days)
      .then((r) => {
        if (cancelled) return;
        setError("");
        setStats(r);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load stats");
      });
    return () => {
      cancelled = true;
    };
  }, [id, days]);

  const data = (stats?.series ?? []).map((d) => ({
    day: d.day.slice(5),
    traces: Number(d.traces),
    errors: Number(d.error_spans),
    p50: d.p50_ms === null ? null : Number(d.p50_ms),
    p95: d.p95_ms === null ? null : Number(d.p95_ms),
    cost: Number(d.cost_usd),
  }));

  const t = stats?.totals;

  return (
    <div>
      <ProjectNav id={id} />

      <div className="toolbar">
        <h2>Overview</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>Last 7 days</option>
          <option value={14}>Last 14 days</option>
          <option value={30}>Last 30 days</option>
        </select>
      </div>

      {error && <div className="error">{error}</div>}
      {!stats && !error && <p className="muted">Loading...</p>}

      {t && (
        <>
          <div className="stat-row">
            <div className="stat">
              <span className="muted">Traces</span>
              <strong>{Number(t.traces).toLocaleString()}</strong>
            </div>
            <div className="stat">
              <span className="muted">Error spans</span>
              <strong>{Number(t.error_spans).toLocaleString()}</strong>
            </div>
            <div className="stat">
              <span className="muted">Latency p50</span>
              <strong>{t.p50_ms === null ? "-" : fmtDuration(t.p50_ms)}</strong>
            </div>
            <div className="stat">
              <span className="muted">Latency p95</span>
              <strong>{t.p95_ms === null ? "-" : fmtDuration(t.p95_ms)}</strong>
            </div>
            <div className="stat">
              <span className="muted">Tokens</span>
              <strong>{(Number(t.tokens_in) + Number(t.tokens_out)).toLocaleString()}</strong>
            </div>
            <div className="stat">
              <span className="muted">Cost</span>
              <strong>{fmtCost(t.cost_usd)}</strong>
            </div>
          </div>

          <div className="chart-grid">
            <ChartCard title="Traces per day">
              <BarChart data={data}>
                <CartesianGrid stroke="#262b36" vertical={false} />
                <XAxis dataKey="day" tick={AXIS} />
                <YAxis tick={AXIS} allowDecimals={false} />
                <Tooltip {...TOOLTIP} />
                <Bar dataKey="traces" name="Traces" fill="#4f7cff" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ChartCard>

            <ChartCard title="Error spans per day">
              <BarChart data={data}>
                <CartesianGrid stroke="#262b36" vertical={false} />
                <XAxis dataKey="day" tick={AXIS} />
                <YAxis tick={AXIS} allowDecimals={false} />
                <Tooltip {...TOOLTIP} />
                <Bar dataKey="errors" name="Error spans" fill="#e5484d" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ChartCard>

            <ChartCard title="Latency per day (ms)">
              <LineChart data={data}>
                <CartesianGrid stroke="#262b36" vertical={false} />
                <XAxis dataKey="day" tick={AXIS} />
                <YAxis tick={AXIS} />
                <Tooltip {...TOOLTIP} />
                <Legend />
                <Line type="monotone" dataKey="p50" name="p50" stroke="#3fae6a" dot={false} strokeWidth={2} />
                <Line type="monotone" dataKey="p95" name="p95" stroke="#f0a43c" dot={false} strokeWidth={2} />
              </LineChart>
            </ChartCard>

            <ChartCard title="Cost per day (USD)">
              <BarChart data={data}>
                <CartesianGrid stroke="#262b36" vertical={false} />
                <XAxis dataKey="day" tick={AXIS} />
                <YAxis tick={AXIS} />
                <Tooltip {...TOOLTIP} />
                <Bar dataKey="cost" name="Cost" fill="#8b7bd8" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ChartCard>
          </div>
          <p className="muted">Days are UTC dates. Latency is the duration of whole traces.</p>
        </>
      )}
    </div>
  );
}