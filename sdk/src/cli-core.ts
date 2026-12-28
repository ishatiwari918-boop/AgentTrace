import { parseArgs } from "node:util";

export interface CompareResponse {
  dataset: string;
  base: { id: number; label: string | null };
  head: { id: number; label: string | null };
  verdict: "pass" | "fail";
  reasons: string[];
  items: { total: number; regressed: number; improved: number; unchanged_pass: number; unchanged_fail: number };
  regressions: {
    key: string;
    head_missing: boolean;
    head_error: string | null;
    failed_scorers: { scorer: string; score: number; reason: string | null }[];
  }[];
  improvements: { key: string }[];
  pass_rate: { base: number | null; head: number | null; delta: number | null };
  scorers: Record<string, { base: number | null; head: number | null; delta: number | null }>;
  latency_p95_ms: { base: number | null; head: number | null; change_pct: number | null };
  cost_usd: { base: number; head: number; change_pct: number | null };
  thresholds?: {
    max_pass_rate_drop: number;
    max_scorer_mean_drop: number;
    max_regressions?: number;
    max_latency_increase_pct?: number;
    max_cost_increase_pct?: number;
  };
}

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

export const USAGE = `AgentTrace command line

Usage:
  agenttrace compare --base <runId> --head <runId> [options]

Compares a new eval run (head) with a baseline run (base) and gives a verdict.

Options:
  --url <url>                       AgentTrace server (default: AGENTTRACE_URL or http://localhost:4000)
  --max-pass-rate-drop <0..1>       largest allowed fall in pass rate (default 0.05)
  --max-scorer-mean-drop <0..1>     largest allowed fall in any scorer's mean (default 0.1)
  --max-regressions <n>             largest number of items that may go from pass to fail
  --max-latency-increase-pct <n>    largest allowed rise in p95 latency, in percent
  --max-cost-increase-pct <n>       largest allowed rise in total cost, in percent
  --json                            print the raw JSON result instead of text
  --markdown                        print a Markdown report (for pull request comments)
  -h, --help                        show this help

The API key is read from the AGENTTRACE_API_KEY environment variable.

Exit codes: 0 = pass, 1 = quality regression, 2 = the comparison could not be made.`;

const pct = (v: number | null): string => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
const runName = (r: { id: number; label: string | null }): string =>
  r.label ? `"${r.label}" (run ${r.id})` : `run ${r.id}`;

export function formatText(d: CompareResponse): string {
  const lines: string[] = [];
  lines.push(`Compare ${runName(d.base)} -> ${runName(d.head)}  [dataset: ${d.dataset}]`);
  lines.push(`VERDICT: ${d.verdict.toUpperCase()}`);
  for (const r of d.reasons) lines.push(`  - ${r}`);
  lines.push("");
  lines.push(`Pass rate: ${pct(d.pass_rate.base)} -> ${pct(d.pass_rate.head)}`);
  for (const [name, s] of Object.entries(d.scorers)) {
    lines.push(`  ${name.padEnd(18)} mean ${s.base ?? "n/a"} -> ${s.head ?? "n/a"}`);
  }
  const i = d.items;
  lines.push("");
  lines.push(
    `Items: ${i.regressed} regressed, ${i.improved} improved, ${i.unchanged_pass} still pass, ${i.unchanged_fail} still fail`
  );
  for (const r of d.regressions) {
    const why = r.head_missing
      ? "no result"
      : r.head_error ?? r.failed_scorers.map((f) => `${f.scorer}: ${f.reason ?? "failed"}`).join("; ");
    lines.push(`  REGRESSED ${r.key}: ${why}`);
  }
  for (const r of d.improvements) lines.push(`  improved  ${r.key}`);
  return lines.join("\n");
}

export const COMMENT_MARKER = "<!-- agenttrace-eval -->";

const esc = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const signed = (n: number, digits: number, suffix = ""): string =>
  `${n > 0 ? "+" : ""}${n.toFixed(digits)}${suffix}`;
const mdRun = (r: { id: number; label: string | null }): string =>
  r.label ? `\`${r.label}\` (run ${r.id})` : `run ${r.id}`;
const MAX_ROWS = 20;

export function formatMarkdown(d: CompareResponse): string {
  const ok = d.verdict === "pass";
  const L: string[] = [];
  L.push(COMMENT_MARKER);
  L.push(`## AgentTrace eval: ${ok ? ":white_check_mark: no quality regression" : ":x: quality regression"}`);
  L.push("");
  L.push(`Dataset \`${d.dataset}\`, base ${mdRun(d.base)} compared with head ${mdRun(d.head)}.`);
  L.push("");
  L.push("| Metric | Base | Head | Change |");
  L.push("|---|---|---|---|");

  const pr = d.pass_rate;
  L.push(
    `| Pass rate | ${pct(pr.base)} | ${pct(pr.head)} | ${pr.delta === null ? "n/a" : signed(pr.delta * 100, 1, " pts")} |`
  );
  for (const [name, s] of Object.entries(d.scorers)) {
    L.push(
      `| ${esc(name)} (mean) | ${s.base ?? "n/a"} | ${s.head ?? "n/a"} | ${s.delta === null ? "n/a" : signed(s.delta, 2)} |`
    );
  }
  const ms = (v: number | null): string => (v === null ? "n/a" : `${v} ms`);
  const lat = d.latency_p95_ms;
  L.push(
    `| p95 latency | ${ms(lat.base)} | ${ms(lat.head)} | ${lat.change_pct === null ? "n/a" : signed(lat.change_pct, 1, "%")} |`
  );
  const cost = d.cost_usd;
  L.push(
    `| Cost | $${cost.base} | $${cost.head} | ${cost.change_pct === null ? "n/a" : signed(cost.change_pct, 1, "%")} |`
  );

  if (!ok && d.reasons.length > 0) {
    L.push("", "**Why this failed**", "");
    for (const r of d.reasons) L.push(`- ${esc(r)}`);
  }

  const i = d.items;
  L.push(
    "",
    `**${i.regressed} regressed, ${i.improved} improved, ${i.unchanged_pass} still pass, ${i.unchanged_fail} still fail** (${i.total} items)`
  );
  if (d.regressions.length > 0) {
    L.push("", "| Regressed item | What went wrong |", "|---|---|");
    for (const r of d.regressions.slice(0, MAX_ROWS)) {
      const why = r.head_missing
        ? "no result in the head run"
        : r.head_error ?? r.failed_scorers.map((f) => `${f.scorer}: ${f.reason ?? "failed"}`).join("; ");
      L.push(`| \`${esc(r.key)}\` | ${esc(why)} |`);
    }
    const more = i.regressed - Math.min(d.regressions.length, MAX_ROWS);
    if (more > 0) L.push("", `...and ${more} more.`);
  }
  if (d.improvements.length > 0) {
    L.push("", `Improved: ${d.improvements.slice(0, MAX_ROWS).map((x) => `\`${esc(x.key)}\``).join(", ")}`);
  }

  const t = d.thresholds;
  if (t) {
    const parts = [
      `pass rate may drop at most ${(t.max_pass_rate_drop * 100).toFixed(1)} pts`,
      `a scorer mean at most ${t.max_scorer_mean_drop}`,
    ];
    if (t.max_regressions !== undefined) parts.push(`regressions at most ${t.max_regressions}`);
    if (t.max_latency_increase_pct !== undefined) parts.push(`p95 latency at most +${t.max_latency_increase_pct}%`);
    if (t.max_cost_increase_pct !== undefined) parts.push(`cost at most +${t.max_cost_increase_pct}%`);
    L.push("", `<sub>Limits: ${parts.join(", ")}.</sub>`);
  }
  return L.join("\n");
}

export async function run(
  argv: string[],
  env: Record<string, string | undefined>,
  io: CliIo,
  fetchFn: typeof fetch = fetch
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        base: { type: "string" },
        head: { type: "string" },
        url: { type: "string" },
        json: { type: "boolean" },
        markdown: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        "max-pass-rate-drop": { type: "string" },
        "max-scorer-mean-drop": { type: "string" },
        "max-regressions": { type: "string" },
        "max-latency-increase-pct": { type: "string" },
        "max-cost-increase-pct": { type: "string" },
      },
    });
  } catch (err) {
    io.err(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (positionals.length === 0) {
    io.err(USAGE);
    return 2;
  }
  if (positionals[0] !== "compare") {
    io.err(`Unknown command '${positionals[0]}'\n\n${USAGE}`);
    return 2;
  }

  if (values.json && values.markdown) {
    io.err("Use either --json or --markdown, not both.");
    return 2;
  }

  const baseId = values.base;
  const headId = values.head;
  if (!baseId || !headId || !/^\d+$/.test(baseId) || !/^\d+$/.test(headId)) {
    io.err("--base and --head are required and must be run numbers, for example: --base 12 --head 13");
    return 2;
  }

  const apiKey = env.AGENTTRACE_API_KEY?.trim();
  if (!apiKey) {
    io.err("No API key. Set the AGENTTRACE_API_KEY environment variable.");
    return 2;
  }
  const baseUrl = (values.url ?? env.AGENTTRACE_URL ?? "http://localhost:4000").replace(/\/+$/, "");

  const params = new URLSearchParams({ base: baseId, head: headId });
  const limits: Record<string, string | undefined> = {
    max_pass_rate_drop: values["max-pass-rate-drop"],
    max_scorer_mean_drop: values["max-scorer-mean-drop"],
    max_regressions: values["max-regressions"],
    max_latency_increase_pct: values["max-latency-increase-pct"],
    max_cost_increase_pct: values["max-cost-increase-pct"],
  };
  for (const [name, v] of Object.entries(limits)) if (v !== undefined) params.set(name, v);

  let res: Response;
  try {
    res = await fetchFn(`${baseUrl}/v1/eval/compare?${params}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    io.err(`Could not reach ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON, handled below
  }
  if (!res.ok) {
    io.err(`Compare failed (${res.status}): ${data?.error ?? text.slice(0, 200)}`);
    return 2;
  }
  if (!data || (data.verdict !== "pass" && data.verdict !== "fail")) {
    io.err("The server returned something that is not a comparison result.");
    return 2;
  }

  io.out(
    values.json
      ? JSON.stringify(data, null, 2)
      : values.markdown
        ? formatMarkdown(data as CompareResponse)
        : formatText(data as CompareResponse)
  );
  return data.verdict === "fail" ? 1 : 0;
}