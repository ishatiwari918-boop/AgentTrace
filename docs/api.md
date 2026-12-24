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