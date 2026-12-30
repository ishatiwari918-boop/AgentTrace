export function fmtDuration(ms: number): string {
  const n = Number(ms);
  if (n >= 1000) return `${(n / 1000).toFixed(2)} s`;
  return `${Math.round(n)} ms`;
}

export function fmtCost(usd: number): string {
  const n = Number(usd);
  if (!n) return "$0";
  return n < 0.01 ? `$${n.toFixed(5)}` : `$${n.toFixed(4)}`;
}

export function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString();
}

export function fmtPct(fraction: number | null | undefined): string {
  if (fraction === null || fraction === undefined) return "-";
  return `${(Number(fraction) * 100).toFixed(1)}%`;
}

export function fmtSigned(n: number | null | undefined, digits = 1, suffix = ""): string {
  if (n === null || n === undefined) return "-";
  const v = Number(n);
  return `${v > 0 ? "+" : ""}${v.toFixed(digits)}${suffix}`;
}