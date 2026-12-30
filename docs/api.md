# AgentTrace API

Two kinds of credentials:
- **API key** (`at_...`): used by the SDK for `POST /v1/ingest` only.
- **Login token** (JWT, valid 7 days): used by everything else, as
  `Authorization: Bearer <token>`.

Errors are JSON: `{ "error": "message" }`. Someone else's project, trace or key returns
404, never 403, so it does not reveal that it exists.

## Accounts

| Method and path | Body | Success | Errors |
|---|---|---|---|
| `POST /v1/auth/register` | `{ email, password }` (password 8 to 200 characters) | 201 `{ id, email }` | 400 invalid input, 409 email taken |
| `POST /v1/auth/login` | `{ email, password }` | 200 `{ token, user }` | 401 wrong email or password, 429 after 10 failed attempts per email and IP (15 minute lock) |
| `GET /v1/me` | none | 200 `{ id, email }` | 401 |

## Projects and API keys (login token required)

| Method and path | Body | Success | Errors |
|---|---|---|---|
| `POST /v1/projects` | `{ name }` (1 to 100 characters) | 201 `{ project, api_key }` (the key is shown once) | 400, 403 at 20 projects |
| `GET /v1/projects` | none | 200 `{ projects: [{ id, name, created_at, active_keys }] }` | |
| `GET /v1/projects/:id/keys` | none | 200 `{ keys: [{ id, key_prefix, created_at, revoked_at }] }` | 404 |
| `POST /v1/projects/:id/keys` | none | 201 `{ key, api_key }` (shown once) | 403 at 10 active keys, 404 |
| `DELETE /v1/projects/:id/keys/:keyId` | none | 204 | 404 |

## Ingestion (API key required)

`POST /v1/ingest` with body `{ "spans": [ ... ] }` (1 to 500 spans, body up to 1 MB).
Required span fields: `trace_id`, `span_id`, `name`, `start_time`, `end_time` (ISO dates).
Optional: `parent_id`, `kind`, `input`, `output`, `model`, `tokens_in`, `tokens_out`,
`cost_usd`, `status`, `error`, `metadata`. See `span-format.md`.

Replies 202 with `{ received, saved }` (direct mode) or `{ received, queued: true }`
(queue mode, where 202 means accepted and queued, not yet saved).
Errors: 400 invalid span, 401 missing, invalid or revoked key, 413 more than 500 spans,
429 rate limit (see the `Retry-After` header).

## Reading data (login token required)

### `GET /v1/projects/:id/traces`

Newest traces first, one row per trace (a trace is listed once its root span exists).

Query parameters: `limit` (1 to 100, default 50), `cursor` (from the previous reply),
`status` (`error` = traces with an error span, `ok` = without), `name` (root span name),
`from` and `to` (ISO dates, on the start time).

```json
{
  "traces": [
    { "trace_id": "t_1", "name": "answer-question", "start_time": "2026-12-24T10:00:00.000Z",
      "duration_ms": 570, "span_count": 8, "error_count": 0, "tokens": 640, "cost_usd": 0.0011 }
  ],
  "next_cursor": "eyJ0IjoiMjAyNi4uLiJ9"
}
```

`next_cursor` is `null` on the last page. A bad cursor, limit, status or date returns 400.

### `GET /v1/projects/:id/traces/:traceId`

All spans of one trace in tree order (a parent, then its children), ready for a
waterfall chart. Each span has `depth`, `offset_ms` (from the start of the trace) and
`duration_ms`. Spans whose parent is missing appear at depth 0. At most 5,000 spans
are returned (`trace.truncated` is true if there were more).

```json
{
  "trace": { "trace_id": "t_1", "start_time": "...", "end_time": "...", "duration_ms": 1000,
             "span_count": 5, "error_count": 1, "tokens": 0, "cost_usd": 0, "truncated": false },
  "spans": [
    { "span_id": "s1", "parent_id": null, "name": "root", "kind": "chain", "depth": 0,
      "offset_ms": 0, "duration_ms": 1000, "status": "ok", "error": null, "model": null,
      "tokens_in": null, "tokens_out": null, "cost_usd": null,
      "input": null, "output": null, "metadata": {} }
  ]
}
```

### `GET /v1/projects/:id/stats?days=7`

`days` is 1 to 90 (default 7). Days are UTC dates and include today. Days with no data are
returned as zeros.

```json
{
  "days": 7, "timezone": "UTC",
  "totals": { "traces": 49402, "error_spans": 7966, "avg_ms": 756, "p50_ms": 757.1,
              "p95_ms": 1430, "tokens_in": 54234284, "tokens_out": 24627992, "cost_usd": 98.699961 },
  "series": [ { "day": "2026-12-18", "traces": 0, "error_spans": 0, "avg_ms": null,
                "p50_ms": null, "p95_ms": null, "tokens_in": 0, "tokens_out": 0, "cost_usd": 0 } ]
}
```

`avg_ms`, `p50_ms` and `p95_ms` are trace durations (root spans). `error_spans` counts spans,
not traces.

## Health

`GET /health` (no credentials): `{ status, db, queue_depth, ingest_mode, rate_limit_spans_per_sec }`.

## Evaluation API

These endpoints use an API key, like ingest: `Authorization: Bearer at_...`. Datasets and runs belong to the project of the key, so another project's runs always return `404`.

### Datasets

A dataset is a fixed list of test items. Each item has a stable `key`, so the same item can be matched across runs.

**`PUT /v1/eval/datasets/:name/items`** adds or updates items. It creates the dataset if it does not exist.

```json
{ "items": [
  { "key": "q1", "input": "Where is login handled?", "expected": { "contains": ["auth"], "files": ["auth.js"] }, "metadata": {} }
] }
```

- Up to 500 items per request and 5,000 per dataset.
- Keys must be unique inside one request (`400` otherwise).
- An existing key is updated, not duplicated.

**`GET /v1/eval/datasets/:name/items`** returns the items of a dataset.

**`GET /v1/eval/datasets`** lists the datasets of the project.

### Runs

**`POST /v1/eval/runs`** starts a run.

```json
{ "dataset": "qa", "label": "baseline", "config": { "model": "x" } }
```

Returns `201` with `{ "run_id": 12, "dataset": "qa", "item_count": 3 }`. `404` if the dataset does not exist.

**`POST /v1/eval/runs/:runId/results`** uploads results (up to 500 per request). Sending the same key again replaces it.

```json
{ "results": [
  { "key": "q1",
    "output": { "answer": "..." },
    "scores": { "contains": { "score": 1, "passed": true, "reason": "optional" } },
    "trace_id": "optional", "latency_ms": 840, "cost_usd": 0.0004, "error": null }
] }
```

- `score` is a number from 0 to 1. `passed` defaults to `score >= 0.5` if left out.
- At most 20 scorers per item, at most 5,000 results per run.
- Returns `{ "saved": 3 }`.
- `400` for a key that is not in the dataset, a bad score or an empty list. `409` if the run is already finished.

**`POST /v1/eval/runs/:runId/finish`** closes the run and computes the summary. Calling it again returns the same summary.

```json
{ "run_id": 12, "status": "finished", "summary": {
  "items_expected": 3, "items_completed": 3, "items_missing": 0, "items_errored": 0,
  "pass_rate": 0.6667,
  "scorers": { "contains": { "mean": 0.6667, "pass_rate": 0.6667, "count": 3 } },
  "latency_ms": { "avg": 200, "p50": 200, "p95": 290 },
  "cost_usd": 0.0012
} }
```

How the summary is calculated:
- An item **passes** only if it has no error, at least one score, and every score has `passed: true`.
- `pass_rate` divides by **all items in the dataset**, so an item with no result counts as a failure.
- A scorer that does not apply to an item (the SDK sends no score for it) is left out of that scorer's `count`.

**`GET /v1/eval/runs?dataset=qa&limit=20`** lists runs, newest first (`limit` 1 to 100).

**`GET /v1/eval/runs/:runId`** returns `{ "run": { ... }, "results": [ ... ] }`.

### Compare two runs

**`GET /v1/eval/compare?base=<runId>&head=<runId>`** compares a new run (`head`) with a baseline (`base`) and returns a verdict. Both runs must be finished and use the same dataset. Items are matched by `key`.

Optional limits (query parameters):

| Parameter | Default | Meaning |
|---|---|---|
| `max_pass_rate_drop` | `0.05` | Largest allowed fall in pass rate (0 to 1) |
| `max_scorer_mean_drop` | `0.1` | Largest allowed fall in any scorer's mean (0 to 1) |
| `max_regressions` | not set | Largest number of items that may go from pass to fail |
| `max_latency_increase_pct` | not set | Largest allowed rise in p95 latency, in percent |
| `max_cost_increase_pct` | not set | Largest allowed rise in total cost, in percent |

The verdict is `fail` if any limit is broken, or if a scorer that ran in the base run is missing from the head run. Each broken limit adds a line to `reasons`.

```json
{
  "dataset": "qa",
  "base": { "id": 12, "label": "baseline" },
  "head": { "id": 13, "label": "change" },
  "verdict": "fail",
  "reasons": ["pass rate dropped from 66.7% to 33.3% (limit 5.0 points)"],
  "items": { "total": 3, "regressed": 1, "improved": 0, "unchanged_pass": 1, "unchanged_fail": 1 },
  "regressions": [ { "key": "q2", "head_missing": false, "head_error": null,
                     "failed_scorers": [ { "scorer": "contains", "score": 0, "reason": "missing: beta" } ] } ],
  "improvements": [],
  "pass_rate": { "base": 0.6667, "head": 0.3333, "delta": -0.3334 },
  "scorers": { "contains": { "base": 0.6667, "head": 0.5, "delta": -0.1667 } },
  "latency_p95_ms": { "base": 290, "head": 120, "change_pct": -58.6 },
  "cost_usd": { "base": 0.0012, "head": 0.0008, "change_pct": -33.3 }
}
```

`regressions` and `improvements` list at most 100 items each (the counts in `items` are always exact).

Errors: `400` missing or invalid parameters or different datasets, `404` unknown run, `409` a run is not finished.

## Eval endpoints for the dashboard (login token required)

These are read-only and mirror the API-key endpoints above, but use the login token and check that the project belongs to you. Someone else's project or run returns 404.

| Method and path | Success |
|---|---|
| `GET /v1/projects/:id/eval/runs?limit=50` | 200 `{ runs: [ { id, dataset, label, status, config, summary, started_at, finished_at } ] }`, newest first (`limit` 1 to 100) |
| `GET /v1/projects/:id/eval/runs/:runId` | 200 `{ run, results: [ { key, output, scores, trace_id, latency_ms, cost_usd, error } ] }` |
| `GET /v1/projects/:id/eval/compare?base=&head=&max_regressions=` | 200, same body as `GET /v1/eval/compare`. Only the optional `max_regressions` limit is supported here; the other limits use their defaults. |

Errors: `400` bad parameters or different datasets, `404` unknown project or run, `409` a run is not finished.