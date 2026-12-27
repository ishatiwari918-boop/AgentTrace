# Benchmarks

All numbers come from my laptop, with PostgreSQL running in Docker on the same machine. They are only meaningful for comparing before and after, not as absolute figures.

## Ingest throughput

Load test: `npm run loadtest` in `server/`. It sends 20,000 fake spans (10 per trace, with parent links) in requests of 50 spans, with 10 requests in flight at once. 500 spans of warmup are not timed. The server runs with `LOG_INGEST=off`. After every run the number of rows in the database was checked against the number of spans sent, and they matched each time.

| Date | Version | Spans per request | Parallel requests | Spans/s | p50 ms | p99 ms | Errors |
|---|---|---|---|---|---|---|---|
| 2026-11-11 | Baseline: one INSERT per span | 50 | 10 | 2911 | 166.4 | 228.4 | 0 |
| 2026-11-11 | Bulk insert: one INSERT per request | 50 | 10 | 21552 | 21.6 | 42.3 | 0 |

Each row shows the middle of three runs.

- Baseline runs: 2827, 2990 and 2911 spans/s.
- Bulk insert runs: 19905, 21552 and 23931 spans/s.

Bulk insert was about 7x the baseline throughput (about 6.7x to 8.5x across individual runs). Per-request p50 latency fell from 166.4 ms to 21.6 ms, and p99 from 228.4 ms to 42.3 ms.

Caveat: each bulk run takes under one second, so a small hiccup moves the result, and the load generator (one Node process building and sending JSON) may now be part of the limit. Later rows use a longer test.

## SDK overhead

Benchmark: `npm run bench` in `sdk/`. It times 20,000 calls of an empty function, once bare and once wrapped in `trace()`. Spans are sent in the background to a local server that discards them.

| Case | Mean | p50 | p99 |
|---|---|---|---|
| Bare function | 0.3 us | 0.2 us | 1.6 us |
| Wrapped in `trace()` | 4.1 us | 3.1 us | 17.3 us |

Overhead per call: about 3.9 us on average. All 22,000 spans sent (including warmup) were received by the server. This measures the cost of `trace()` itself. Real LLM calls take hundreds of milliseconds, so this overhead is a tiny fraction of them.

## How to reproduce the ingest benchmark

1. `docker compose up -d`
2. In `server/`, run `npm run create-project -- "loadtest"` and save the key it prints.
3. Start the server without the file watcher and with quiet logging: `$env:LOG_INGEST = "off"`, then `npx tsx src/index.ts`.
4. In another terminal in `server/`: `$env:AGENTTRACE_KEY = "<loadtest key>"`, then `npm run loadtest`.
5. Delete the test data between runs: `DELETE FROM spans WHERE project_id = (SELECT id FROM projects WHERE name = 'loadtest');`
6. Repeat three times and report the middle run.

## Direct vs queue mode (100,000 spans, 50 per request, 10 parallel)

| Mode | Accepted spans/s | End-to-end spans/s | p50 (ms) | p99 (ms) |
|---|---|---|---|---|
| direct (bulk insert) | 17,896 | 17,756 | 25.9 | 55.0 |
| queue, 1 worker | 27,741 | 7,800 | 16.5 | 34.4 |

Queue runs (accepted / end-to-end): 26,994 / 7,890, 27,741 / 7,352, 27,764 / 7,800.
Direct p99 across three runs ranged 55.0 to 100.0 ms.

Queue mode returns sooner and has lower latency because a request only writes one
row to `ingest_queue`. A single worker saves spans more slowly than direct mode
because it also reads the JSON back and deletes the queue rows. The queue trades
peak write speed for durability (spans are stored before the API replies) and for
isolation from database slowdowns.

## Query speed at 1,000,000 spans

Data: 1,000,000 spans in 125,000 traces (8 spans each) spread over 14 days, 2% errors.
Second run of each query (warm cache), PostgreSQL in Docker on a laptop.

| Query | Before | After | Plan after |
|---|---|---|---|
| Newest 50 traces | 0.26 ms | 0.28 ms | index scan (existing index) |
| One trace (8 spans) | 0.21 ms | 0.24 ms | index scan (existing index) |
| Daily stats, last 7 days (about 500,000 spans) | 976 ms | 385 ms | index-only scan + in-memory hash aggregate |
| Newest 50 errors | 0.76 ms | 2.77 ms | index scan (existing index) |

The first three fixes were measured one at a time for the daily stats query:
976 ms (full table scan, sort spilled to disk), 652 ms with a covering index
(project_id, start_time) INCLUDE (end_time, parent_id, status, cost_usd), and
385 ms when the query is allowed 64 MB of sort memory (work_mem), which lets it
use a hash aggregate instead of an on-disk sort. The app sets work_mem for that
query only. The other three queries were already fast with the original indexes,
so no index was added for them. The 0.76 to 2.77 ms change on the errors query is
cache noise.

Cost of the extra index on ingestion (direct mode, 100,000 spans, 3 runs each):

| | Accepted spans/s (median) | End-to-end spans/s | p50 | p99 |
|---|---|---|---|---|
| Before the index | 17,896 | 17,756 | 25.9 ms | 55.0 ms |
| After the index | 17,442 | 17,318 | 26.4 ms | 55.4 ms |

The difference is inside the run-to-run spread (about 16,400 to 19,500 spans/s).

Reproduce: `Get-Content server\bench\seed-1m.sql -Raw | docker compose exec -T db psql -U agenttrace -d agenttrace`
then `Get-Content server\bench\queries.sql -Raw | docker compose exec -T db psql -U agenttrace -d agenttrace`
(run the second command twice and read the second output).

## Chaos test (worker crashes)

Setup: API in queue mode, 200,000 uniquely numbered spans sent in requests of 50
(5 in parallel). A supervisor hard-kills the worker process every 1.5 to 3.5 seconds
and restarts it, with no clean shutdown, while spans are being sent and drained.
Every 10th request is sent twice on purpose to simulate an SDK retry after a timeout.
After the queue drains, the database is checked against the spans the API acknowledged
with 202.

| Run | Spans acknowledged | Worker killed | Lost | Duplicated | Dead letters | Queue left |
|---|---|---|---|---|---|---|
| 1 | 200,000 | 12 | 0 | 0 | 0 | 0 |
| 2 | 200,000 | 8 | 0 | 0 | 0 | 0 |
| 3 | 200,000 | 8 | 0 | 0 | 0 | 0 |

Result: 0 of 600,000 acknowledged spans lost or duplicated across 28 worker kills,
including 1,200 duplicate deliveries.

Why it holds: the worker saves spans and deletes their queue rows in one database
transaction, so a crash rolls both back and the requests are picked up again, and the
unique constraint on (project_id, span_id) with ON CONFLICT DO NOTHING makes repeated
saves harmless.

Scope: this covers worker crashes and duplicate deliveries. It does not cover the API
process crashing or PostgreSQL itself going down. A span is only guaranteed once the API
has replied 202 (spans in the SDK's memory queue are lost if the app process dies
before they are sent).

Reproduce: `npm run create-project -- "chaos"`, set `AGENTTRACE_KEY`, start the API with
`INGEST_MODE=queue` (no worker running), then `TOTAL=200000 CHAOS_MAX_MS=90000 DRAIN_TIMEOUT_MS=180000 npm run chaos`
(in PowerShell, set each variable with `$env:NAME = "value"` first).

## API endpoint timings at 1,000,000 spans

Data: the 1,000,000-span project from the query benchmark (125,000 traces).
Measured from PowerShell with `Invoke-RestMethod` on the same laptop, so each figure
includes about 10 to 20 ms of client overhead. 20 requests per endpoint (stats: 10),
warm cache unless noted.

| Endpoint | Median | p95 | Max |
|---|---|---|---|
| Trace list, first page (50 traces) | 9.5 ms | 13.2 ms | 61.1 ms |
| Trace list, page 101 (about 5,000 traces deep) | 11.0 ms | 13.8 ms | 31.4 ms |
| Trace list, errors only | 13.6 ms | 17.6 ms | 31.6 ms |
| One trace (8 spans) | 7.5 ms | 9.9 ms | 11.7 ms |
| Stats, 7 days (about 500,000 spans) | 464 ms | n/a | 1,450 ms (first, cold-cache request) |

Cursor paging keeps deep pages as fast as the first page (11.0 ms vs 9.5 ms median).

Stats query: the covering index first included only end_time, parent_id, status and
cost_usd. The stats endpoint also sums tokens, which forced table lookups; adding
tokens_in and tokens_out to the index took warm runs from about 494 to 601 ms down to
430 to 437 ms. The query runs with work_mem set to 64 MB for that one transaction.
The API's totals were checked against the same query run directly in SQL
(traces, error spans, tokens and cost all matched).

Automated tests: `npm test` runs 12 API tests against the real database
(accounts, project isolation between users, key revocation, pagination, filters,
trace tree ordering, stats totals).

## Evaluating a real app: CodeMind

The eval system was used on CodeMind, a codebase question-answering app (hybrid search, a relevance filter and a Groq model). The dataset is CodeMind's own 21 questions: 16 that the code can answer and 5 that it cannot (the app should refuse those). The index has 85 chunks.

| Run | Mode | Pass rate | `retrieval_chunk` |
|---|---|---|---|
| Baseline | Full pipeline with the model | 81.0% (17 of 21), 0 errors | 75.0% |
| Retrieval baseline | Search and filter only, no model | 85.7% | 81.3% |
| Retrieval, degraded index | Three files dropped from the index | 66.7% | 56.3% |

**Planted regression.** The degraded run simulates a bad change to the ignore list that silently drops `router.js`, `auth.js` and `cache.js`. `compare` returned `fail` (pass rate down 19 points, `retrieval_chunk` mean down 0.25) and listed exactly the four affected questions, with what was retrieved instead. It exited with code 1.

**What was learned**
- Groq's free tier allows 7,000 input tokens per minute and 100 requests per day on the model used. Back-to-back questions hit the per-minute limit, so the runner waits for the time Groq asks for and retries; other errors are not retried. A full model run uses about 42 requests, so only two fit in a day.
- Because of that limit, the check meant for pull requests is retrieval-only. It makes no model calls and takes about a minute. The full run is for occasional use.
- With 21 items, one item is worth 4.8 points of pass rate, which is below the default 5-point limit. A single-question regression would not trip that limit by itself, so small datasets should also set `max_regressions=0`.