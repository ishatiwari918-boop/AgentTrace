#!/usr/bin/env node
import { run } from "./cli-core";

const line = (s: string): string => (s.endsWith("\n") ? s : s + "\n");

run(process.argv.slice(2), process.env, {
  out: (s) => process.stdout.write(line(s)),
  err: (s) => process.stderr.write(line(s)),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`Unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 2;
  }
);