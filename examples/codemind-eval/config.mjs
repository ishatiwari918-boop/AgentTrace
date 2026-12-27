import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function readKey() {
  if (process.env.AT_KEY) return process.env.AT_KEY.trim();
  try {
    return fs.readFileSync(path.join(here, ".key"), "utf8").trim();
  } catch {
    return "";
  }
}

export const apiKey = readKey();
export const baseUrl = process.env.AT_URL ?? "http://localhost:4000";

if (!apiKey) {
  console.error("No AgentTrace API key found. Put it in examples/codemind-eval/.key or set AT_KEY.");
  process.exit(1);
}