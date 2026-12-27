import { apiKey, baseUrl } from "./config.mjs";

// Usage: node compare.mjs <baseRunId> <headRunId>
// Exit code: 0 = pass, 1 = quality regression, 2 = could not compare
const [baseId, headId] = process.argv.slice(2);
if (!baseId || !headId) {
  console.error("Usage: node compare.mjs <baseRunId> <headRunId>");
  process.exit(2);
}

const res = await fetch(`${baseUrl}/v1/eval/compare?base=${baseId}&head=${headId}`, {
  headers: { authorization: `Bearer ${apiKey}` },
});
const data = await res.json();
if (!res.ok) {
  console.error(`Compare failed (${res.status}): ${data.error}`);
  process.exit(2);
}

const pct = (v) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);
console.log(`\nCompare "${data.base.label}" (run ${data.base.id}) -> "${data.head.label}" (run ${data.head.id})`);
console.log(`VERDICT: ${data.verdict.toUpperCase()}`);
for (const r of data.reasons) console.log(`  - ${r}`);
console.log(`\nPass rate: ${pct(data.pass_rate.base)} -> ${pct(data.pass_rate.head)}`);
for (const [name, s] of Object.entries(data.scorers)) {
  console.log(`  ${name.padEnd(18)} mean ${s.base} -> ${s.head}`);
}
const i = data.items;
console.log(`\nItems: ${i.regressed} regressed, ${i.improved} improved, ${i.unchanged_pass} still pass, ${i.unchanged_fail} still fail`);
for (const r of data.regressions) {
  const why = r.head_missing
    ? "no result"
    : r.head_error ?? r.failed_scorers.map((f) => `${f.scorer}: ${f.reason ?? "failed"}`).join("; ");
  console.log(`  REGRESSED ${r.key}: ${why}`);
}
console.log("");
process.exit(data.verdict === "fail" ? 1 : 0);