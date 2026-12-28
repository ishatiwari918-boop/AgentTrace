// AgentTrace eval gate.
// Runs your eval on the base commit and on the pull request commit inside a throwaway AgentTrace
// (a Postgres container plus the server), compares the two runs, reports the result and exits
// with 1 if quality dropped (0 = pass, 2 = the gate itself could not run).
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { run as runCompare, COMMENT_MARKER } from "../sdk/src/cli-core.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const sdkDir = path.join(repoRoot, "sdk");
const serverDir = path.join(repoRoot, "server");

const log = (msg) => console.log(`[agenttrace] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- settings (the Action maps its inputs to these AT_ variables) ----------
const evalCommand = process.env.AT_EVAL_COMMAND;
if (!evalCommand) {
  console.error("AT_EVAL_COMMAND is required: the command that runs your eval once.");
  process.exit(2);
}
const installCommand = process.env.AT_INSTALL_COMMAND ?? "npm ci";
const compareArgs = (process.env.AT_COMPARE_ARGS ?? "").split(/\s+/).filter(Boolean);
const headDir = path.resolve(process.env.AT_HEAD_DIR ?? process.env.GITHUB_WORKSPACE ?? process.cwd());
const baseDirInput = process.env.AT_BASE_DIR ? path.resolve(process.env.AT_BASE_DIR) : null;
const baseSha = process.env.AT_BASE_SHA ?? "";
const port = Number(process.env.AT_PORT ?? 4100);
const dbPort = Number(process.env.AT_DB_PORT ?? 55433);
const serverUrl = `http://127.0.0.1:${port}`;
const githubToken = process.env.AT_GITHUB_TOKEN ?? "";

// ---- things to clean up at the end ----------------------------------------
let serverProc = null;
let dbName = null;
let worktreeDir = null;

function cleanup() {
  try {
    serverProc?.kill();
  } catch {
    // already gone
  }
  if (dbName) spawnSync("docker", ["rm", "-f", dbName], { stdio: "ignore" });
  if (worktreeDir) spawnSync("git", ["worktree", "remove", "--force", worktreeDir], { cwd: headDir, stdio: "ignore" });
}
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

// ---- helpers ---------------------------------------------------------------
function sh(command, { cwd, env: extraEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: "inherit", env: { ...process.env, ...extraEnv } });
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function waitFor(check, what, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if (await check()) return;
    } catch {
      // not ready yet
    }
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(500);
  }
}

async function api(method, route, { body, bearer } = {}) {
  const headers = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(serverUrl + route, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON
  }
  if (!res.ok) throw new Error(`${method} ${route} failed (${res.status}): ${json?.error ?? text.slice(0, 200)}`);
  return json;
}

// ---- the throwaway AgentTrace ------------------------------------------------
async function startAgentTrace() {
  const databaseUrl = `postgres://agenttrace:agenttrace@127.0.0.1:${dbPort}/agenttrace`;
  const jwtSecret = crypto.randomBytes(32).toString("hex");
  const serverEnv = { DATABASE_URL: databaseUrl, JWT_SECRET: jwtSecret, PORT: String(port) };

  dbName = `agenttrace-gate-${process.pid}`;
  log("starting Postgres in Docker");
  const started = spawnSync(
    "docker",
    [
      "run", "-d", "--rm", "--name", dbName, "-p", `${dbPort}:5432`,
      "-e", "POSTGRES_USER=agenttrace", "-e", "POSTGRES_PASSWORD=agenttrace", "-e", "POSTGRES_DB=agenttrace",
      "postgres:16",
    ],
    { encoding: "utf8" }
  );
  if (started.status !== 0) {
    throw new Error(`Could not start Postgres with Docker: ${started.stderr || started.stdout}`);
  }
  // The postgres image starts a temporary server first and then restarts, so wait for the second "ready".
  await waitFor(() => {
    const r = spawnSync("docker", ["logs", dbName], { encoding: "utf8" });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    return (text.match(/database system is ready to accept connections/g) ?? []).length >= 2;
  }, "Postgres");

  if (!fs.existsSync(path.join(serverDir, "node_modules"))) {
    log("installing the AgentTrace server's dependencies");
    if ((await sh("npm ci", { cwd: serverDir })) !== 0) throw new Error("npm ci failed in the server folder.");
  }
  log("creating the database tables");
  if ((await sh("npm run migrate", { cwd: serverDir, env: serverEnv })) !== 0) {
    throw new Error("The database migration failed.");
  }

  log("starting the AgentTrace server");
  serverProc = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: serverDir,
    env: { ...process.env, ...serverEnv },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await waitFor(async () => (await fetch(`${serverUrl}/health`)).ok, "the AgentTrace server");

  const email = `ci_${crypto.randomBytes(6).toString("hex")}@example.com`;
  const password = crypto.randomBytes(16).toString("hex");
  await api("POST", "/v1/auth/register", { body: { email, password } });
  const { token } = await api("POST", "/v1/auth/login", { body: { email, password } });
  const created = await api("POST", "/v1/projects", { body: { name: "ci-eval" }, bearer: token });
  console.log(`::add-mask::${created.api_key}`); // hides the key in GitHub logs
  return created.api_key;
}

// ---- running the eval on one side ------------------------------------------
const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
const sdkBin = path.join(sdkDir, "node_modules", ".bin");

async function listRunIds(apiKey) {
  const data = await api("GET", "/v1/eval/runs?limit=100", { bearer: apiKey });
  return data.runs.map((r) => r.id);
}

async function runSide(label, targetDir, apiKey) {
  if (installCommand.trim() !== "") {
    log(`${label}: installing dependencies in ${targetDir}`);
    const code = await sh(installCommand, { cwd: targetDir });
    if (code !== 0) throw new Error(`The install command failed for the ${label} commit (exit ${code}).`);
  }
  const before = new Set(await listRunIds(apiKey));
  log(`${label}: running the eval`);
  const code = await sh(evalCommand, {
    cwd: headDir,
    env: {
      AGENTTRACE_URL: serverUrl,
      AGENTTRACE_API_KEY: apiKey,
      AGENTTRACE_LABEL: label,
      AGENTTRACE_TARGET_DIR: targetDir,
      AGENTTRACE_SDK_DIR: sdkDir,
      [pathKey]: `${sdkBin}${path.delimiter}${process.env[pathKey] ?? ""}`,
    },
  });
  if (code !== 0) throw new Error(`The eval command failed for the ${label} commit (exit ${code}).`);
  const created = (await listRunIds(apiKey)).filter((id) => !before.has(id));
  if (created.length !== 1) {
    throw new Error(`The eval command must create exactly one eval run, but it created ${created.length}.`);
  }
  return created[0];
}

// ---- reporting -------------------------------------------------------------
async function upsertPullRequestComment(report) {
  const repo = process.env.GITHUB_REPOSITORY;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!githubToken || !repo || !eventPath) return;
  const prNumber = JSON.parse(fs.readFileSync(eventPath, "utf8")).pull_request?.number;
  if (!prNumber) return;

  const apiBase = process.env.GITHUB_API_URL ?? "https://api.github.com";
  const headers = {
    authorization: `Bearer ${githubToken}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
    "user-agent": "agenttrace-gate",
  };
  try {
    const listRes = await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments?per_page=100`, { headers });
    if (!listRes.ok) throw new Error(`listing comments failed (${listRes.status})`);
    const existing = (await listRes.json()).find((c) => typeof c.body === "string" && c.body.includes(COMMENT_MARKER));
    const res = existing
      ? await fetch(`${apiBase}/repos/${repo}/issues/comments/${existing.id}`, {
          method: "PATCH",
          headers,
          body: JSON.stringify({ body: report }),
        })
      : await fetch(`${apiBase}/repos/${repo}/issues/${prNumber}/comments`, {
          method: "POST",
          headers,
          body: JSON.stringify({ body: report }),
        });
    if (!res.ok) throw new Error(`posting the comment failed (${res.status})`);
    log(existing ? "updated the pull request comment" : "posted a pull request comment");
  } catch (err) {
    // Pull requests from forks get a read-only token, so this must not fail the check.
    console.log(`::warning::Could not post the pull request comment: ${err.message}`);
  }
}

// ---- main ------------------------------------------------------------------
async function main() {
  let baseDir = baseDirInput;
  if (!baseDir) {
    if (!baseSha) throw new Error("Set AT_BASE_DIR (a checkout of the baseline) or AT_BASE_SHA (the baseline commit).");
    log(`checking out the baseline commit ${baseSha.slice(0, 10)}`);
    spawnSync("git", ["fetch", "--no-tags", "--depth=1", "origin", baseSha], { cwd: headDir, stdio: "inherit" });
    worktreeDir = path.join(os.tmpdir(), `agenttrace-base-${process.pid}`);
    const added = spawnSync("git", ["worktree", "add", "--detach", worktreeDir, baseSha], {
      cwd: headDir,
      encoding: "utf8",
    });
    if (added.status !== 0) throw new Error(`Could not check out the baseline commit: ${added.stderr}`);
    baseDir = worktreeDir;
  }

  const apiKey = await startAgentTrace();
  const baseRun = await runSide("base", baseDir, apiKey);
  const headRun = await runSide("head", headDir, apiKey);

  log(`comparing run ${baseRun} (base) with run ${headRun} (head)`);
  const lines = [];
  const io = { out: (s) => lines.push(s), err: (s) => lines.push(s) };
  const code = await runCompare(
    ["compare", "--base", String(baseRun), "--head", String(headRun), "--markdown", ...compareArgs],
    { AGENTTRACE_API_KEY: apiKey, AGENTTRACE_URL: serverUrl },
    io
  );
  const report = lines.join("\n");
  if (code === 2) throw new Error(`The comparison could not be made: ${report}`);
  console.log(`\n${report}\n`);

  const verdict = code === 0 ? "pass" : "fail";
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `verdict=${verdict}\nbase_run=${baseRun}\nhead_run=${headRun}\n`);
  }
  await upsertPullRequestComment(report);

  if (code === 1) console.log("::error::AgentTrace eval gate failed: quality dropped compared with the base commit.");
  return code;
}

main().then(
  (code) => {
    cleanup();
    process.exit(code);
  },
  (err) => {
    console.error(`[agenttrace] ${err.message}`);
    console.log(`::error::AgentTrace eval gate could not run: ${err.message}`);
    cleanup();
    process.exit(2);
  }
);