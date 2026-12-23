# AgentTrace design (v1)

## Problem
Developers building LLM apps (chatbots, RAG systems, agents) cannot easily see
what happens inside a request. When an answer is slow, wrong, or expensive,
they have to guess which step caused it. They also cannot tell whether a prompt
or code change made answers better or worse before shipping it.

## Solution
AgentTrace is an observability and evaluation platform for LLM apps:
- SDK: records each step of a request as a span and sends it to the server
- Ingestion API + queue + worker: receives and stores spans reliably
- Dashboard: shows each request as a trace waterfall, plus latency, cost and errors
- Eval system: scores answers against saved test questions
- GitHub Action: fails a pull request if quality drops

## Architecture
```
App + SDK  ->  Ingestion API  ->  Queue  ->  Worker  ->  PostgreSQL
                                                            |
                                  Dashboard  <-  Query API <-+
                                  GitHub Action  <-  Eval engine <-+
```

Status: SDK, ingestion API, queue, worker (retries and dead-letter table) and per-project rate limit are built. Query API, dashboard, eval engine and GitHub Action are planned.

## In scope (v1)
- Nested spans (traces as trees)
- Batched, non-blocking SDK that never breaks the host app
- Reliable ingestion with retries and a dead-letter table
- Trace list, trace waterfall, latency/cost/error charts
- Datasets, scorers (exact match, retrieval hit, LLM-as-judge), run comparison
- GitHub Action that blocks PRs on regressions

## Out of scope (v1)
- Billing and payments
- Teams, organizations and roles
- Replaying traces with a different model
- SDKs for languages other than TypeScript/JavaScript

## Data model
| Table | Purpose |
|---|---|
| projects | One per app being observed |
| api_keys | Stores only a SHA-256 hash and a short prefix of each key |
| spans | One row per step, UNIQUE (project_id, span_id) |
| ingest_queue | Accepted requests waiting to be saved (JSONB payload, attempt counter, last error) |
| dead_letter | Requests that failed 5 times, kept for inspection |

A span has trace_id, span_id, parent_id, name, start/end time and, for LLM calls,
model, token counts and estimated cost. Spans with the same trace_id form a tree
through parent_id (see span-format.md).

Indexes on spans: (project_id, trace_id) to load one trace, (project_id, start_time DESC)
to list recent activity, and a covering index (project_id, start_time) INCLUDE
(end_time, parent_id, status, cost_usd) for dashboard statistics.

## Key decisions
| Decision | Why | Alternative considered |
|---|---|---|
| PostgreSQL for storage | Familiar, reliable, and fast enough with indexes (measured at 1,000,000 spans, see benchmarks.md) | ClickHouse (faster analytics, but more setup) |
| Queue between API and database | Spans are stored before the API replies, and bursts do not slow the app | Writing directly to the database |
| Queue is a Postgres table (FOR UPDATE SKIP LOCKED) | No extra service, and several workers can run safely without taking the same rows | Redis or Kafka (better at very high volume, more to run) |
| Bulk multi-row INSERT | About 7x faster than one INSERT per span (2,911 to 21,552 spans/s) | One INSERT per span |
| ON CONFLICT (project_id, span_id) DO NOTHING | Retries and duplicate deliveries never create duplicate spans | Checking for existing rows first (slower, racy) |
| SDK batches in memory | Fewer network calls, lower overhead | One request per span |
| SDK retries with backoff and jitter | Survives short outages. 429, 5xx and network errors retry, other 4xx are dropped | Retrying everything (would loop on bad data) |
| SDK queue is capped (10,000 spans) | Memory cannot grow without limit if the server is down | Unbounded queue |
| SDK swallows its own errors | Monitoring must never crash the app it monitors | Throwing errors to the caller |
| Nested spans through AsyncLocalStorage | Child spans find their parent automatically across await, nobody passes IDs around | Passing a context object through every function |
| API keys stored as SHA-256 hashes | A database leak does not expose working keys. Keys are shown once | Storing keys in plain text |
| Batch limit of 500 spans | One request cannot hog the server (413 above the limit) | No limit |
| Per-project token-bucket rate limit (RATE_LIMIT_SPANS_PER_SEC, off by default) | One noisy project cannot flood the server. Excess requests get 429 with Retry-After, and the SDK retries them with backoff. It is kept in memory, so it covers one API process; several API servers would need a shared store such as Redis | A global limit (punishes everyone) or no limit |
| Covering index (project_id, start_time) INCLUDE (end_time, parent_id, status, cost_usd) | Lets the daily stats query use an index-only scan. Measured: no visible effect on ingest speed | Adding an index per query (not needed, the others were already fast) |

## Ingest modes
INGEST_MODE selects the behaviour:
- direct: the API inserts spans and replies { received, saved }.
- queue: the API writes one row to ingest_queue and replies { received, queued }.
  Here 202 means "accepted and queued", not yet saved.

The worker claims up to WORKER_CLAIM requests in one transaction, inserts their
spans, deletes the queue rows and commits. If a batch fails, the worker retries the
requests one by one, so a single bad request cannot block good ones. A request that
fails 5 times moves to the dead_letter table. Together with the idempotent insert, a
crash does not lose or duplicate spans (verified by a chaos test, see benchmarks.md).

Measured trade-off (100,000 spans, 50 per request, 10 parallel requests):
- Queue replies faster: 27,741 vs 17,896 spans/s accepted, p99 34.4 ms vs 55.0 ms.
- One worker saves slower than direct mode: 7,800 vs 17,756 spans/s end to end.

So the queue is chosen for durability and burst handling, not for raw write speed.
More workers are the next lever. See benchmarks.md.

## Failure behaviour
| Situation | What happens |
|---|---|
| Server down | SDK keeps spans in its capped memory queue and retries with backoff |
| Duplicate delivery | Ignored by the unique constraint |
| Worker crashes mid-batch | Transaction rolls back, rows are picked up again |
| Worker stopped | API keeps accepting requests, queue_depth in /health grows |
| One request keeps failing | The worker retries it up to 5 times, then moves it to the dead_letter table. Good requests are not blocked |
| A project sends too much | The API returns 429 with Retry-After. The SDK waits and retries |
| Bad span data | Rejected at the API with 400 and a clear message |

## Success metrics
- SDK overhead per call: about 3.9 us added on average (traced 4.1 us mean,
  17.3 us p99; 20,000 calls, local, empty function)
- Ingestion throughput (direct mode): 17,442 spans/s accepted, 17,318 end to end
  (median of 3 runs, 100,000 spans, with the covering index)
- Ingestion throughput (queue mode, 1 worker): 27,741 spans/s accepted,
  7,800 end to end
- Bulk insert vs one-per-span: 21,552 vs 2,911 spans/s (about 7x)
- Dashboard queries at 1,000,000 spans: trace list, single trace and recent errors under 3 ms; 7-day daily stats 385 ms (976 ms before indexing)
- - Chaos test (worker hard-killed 28 times over 3 runs): 0 of 600,000 acknowledged spans lost, 0 duplicated
- Regressions caught by the GitHub Action on CodeMind: ___