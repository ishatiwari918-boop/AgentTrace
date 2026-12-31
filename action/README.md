# AgentTrace eval gate

A GitHub Action that runs your eval on the base commit and on the pull request, compares the two runs, comments on the pull request and fails the check if quality dropped.

It needs no deployed server and no secrets. The Action starts a throwaway AgentTrace (a Postgres container and the server) on the runner and throws it away at the end.

## What it looks like

A pull request that changes nothing about quality gets a green check and a short report:

![Passing pull request: no quality regression](../docs/images/eval-gate-pass.png)

A pull request that makes search skip three files fails the check. The comment says which metrics dropped and lists every question that used to be answered correctly and no longer is, with what search returned instead:

![Failing pull request: summary and reasons](../docs/images/eval-gate-fail-summary.png)

![Failing pull request: the regressed questions](../docs/images/eval-gate-fail-items.png)

## Use it

```yaml
name: Eval gate
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
  pull-requests: write
jobs:
  eval:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ishatiwari918-boop/agenttrace/action@main
        with:
          eval-command: tsx eval/agenttrace.mjs
          compare-args: --max-regressions 0
```

## What it does

1. Starts Postgres in Docker, applies the schema, starts the AgentTrace server and creates a project and API key.
2. Checks out the base commit of the pull request next to the pull request checkout.
3. For each side (base first, then head) it runs your install command and then your eval command.
4. Compares the two runs with `agenttrace compare`, writes the Markdown report to the job summary and posts or updates a comment on the pull request.
5. Fails the check if quality dropped (exit code 1) or if the gate itself could not run (exit code 2).

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `eval-command` | required | Runs your eval once. It must create exactly one eval run. |
| `install-command` | `npm ci` | Runs in each checkout before the eval. Leave empty to skip. |
| `compare-args` | empty | Extra limits, for example `--max-regressions 0 --max-latency-increase-pct 50`. |
| `base-sha` | the pull request's base | Commit to use as the baseline. |
| `github-token` | the workflow's token | Used to post the comment. |
| `node-version` | `22` | Node version for the gate. |

Output: `verdict` (`pass` or `fail`).

## What your eval command receives

| Variable | Meaning |
|---|---|
| `AGENTTRACE_URL`, `AGENTTRACE_API_KEY` | The throwaway server and its key. Pass them to `evaluate()`. |
| `AGENTTRACE_LABEL` | `base` or `head`. Use it as the run name. |
| `AGENTTRACE_TARGET_DIR` | The checkout to test (the base or the pull request). |
| `AGENTTRACE_SDK_DIR` | The AgentTrace SDK source. Import `src/index.ts` from it. |

The `tsx` command is on the `PATH`. Your eval script always comes from the pull request, and the code under test comes from `AGENTTRACE_TARGET_DIR`, so the same questions are asked of both sides.

See `eval/agenttrace.mjs` in the CodeMind repository for a complete example.

## Limits and notes

- Both sides run on the same runner in the same job, so the comparison does not depend on a stored baseline.
- Use a deterministic eval (for example retrieval without a model). A model call on every pull request can hit provider rate limits and its answers vary between runs.
- Pull requests from forks get a read-only token, so the comment cannot be posted. The report is still written to the job summary and the check still fails on a regression.
- With a small dataset one item is a large share of the pass rate, so set `--max-regressions 0` as well as the default limits.