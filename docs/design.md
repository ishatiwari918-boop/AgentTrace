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

Status: SDK, ingestion API, queue, worker (retries and dead-letter table), per-project rate limit, user accounts, project and API key management, and the query API (trace list, trace detail, stats) are built. The dashboard, eval engine and GitHub Action are planned.

## In scope (v1)
- Nested spans (traces as trees)
- Batched, non-blocking SDK that never breaks the host app
- Reliable ingestion with retries and a dead-letter table
- User accounts, projects owned by a user, API keys that can be created and revoked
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
| users | Dashboard accounts: email and a salted scrypt password hash |
| projects | One per app being observed. Has an owner_id (the user who owns it) |
| api_keys | Stores only a SHA-256 hash and a short prefix of each key. Keys can be revoked |
| spans | One row per step, UNIQUE (project_id, span_id) |
| ingest_queue | Accepted requests waiting to be saved (JSONB payload, attempt counter, last error) |
| dead_letter | Requests that failed 5 times, kept for inspection |

A span has trace_id, span_id, parent_id, name, start/end time and, for LLM calls,
model, token counts and estimated cost. Spans with the same trace_id form a tree
through parent_id (see span-format.md).

Indexes on spans: (project_id, trace_id) to load one trace, (project_id, start_time DESC)
to list recent activity, and a covering index (project_id, start_time) INCLUDE
(end_time, parent_id, status, cost_usd, tokens_in, tokens_out) for dashboard statistics.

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
| Covering index (project_id, start_time) INCLUDE (end_time, parent_id, status, cost_usd, tokens_in, tokens_out) | Lets the stats query use an index-only scan. Ingest speed was measured with the first version of this index (before the token columns were added): no visible effect | Adding an index per query (not needed, the others were already fast) |
| Passwords hashed with scrypt (random salt), login token is a 7-day HS256 JWT | Built-in, memory-hard hashing with no extra dependency. Tokens are stateless, so any API process can check them | bcrypt or sessions in the database |
| Login locks for 15 minutes after 10 failed attempts per email and IP; unknown emails take the same time as wrong passwords | Slows password guessing and does not reveal which emails exist. The counter is in memory, so it covers one API process | No limit |
| Someone else's project returns 404, not 403 | Does not reveal that a project exists | 403 Forbidden |
| Cursor (keyset) pagination on (start_time, id) | Page 101 is as fast as page 1 (11 ms vs 9.5 ms) and never repeats or skips a trace as new ones arrive | OFFSET paging (slower the deeper you go) |
| Stats query runs with work_mem 64 MB for its own transaction | Keeps the grouping in memory instead of spilling to disk | Raising work_mem for the whole database |

## Ingest modes
INGEST_MODE selects the behaviour:
- direct: the API inserts spans and replies { received, saved }.
- queue: the API writes one row to ingest_queue and replies { received, queued }.
  Here 202 means "accepted and queued", not yet saved.

The worker claims up to WORKER_CLAIM requests in one transaction, inserts their
spans, deletes the queue rows and commits. If a batch fails, the worker

## Evaluation system

Goal: make a quality drop in an LLM app visible as a number, and let CI block a change that causes one.

**Parts**
- **Datasets** are fixed lists of questions with expected answers. Each item has a stable `key`, so item "q7" in one run is the same item in every other run.
- **Runs** store one result per item: the output, the scores, latency, cost, an optional error and an optional trace id that links to the trace in the dashboard.
- **Scorers** run in the SDK, not on the server. A scorer returns a score from 0 to 1 with a pass flag and a reason. The server only stores and aggregates scores, so scorers can use any logic, including an LLM judge, without the server holding provider keys.
- **Compare** takes two finished runs and gives a verdict, which the GitHub Action uses to pass or fail a pull request.

**Decisions and why**
- A scorer returns `null` when it does not apply (for example, no expected files for an item). That item is skipped for that scorer instead of being counted as a failure, so one scorer cannot drag down items it does not cover.
- An item passes only if it has no error, at least one score and every score passed. The pass rate divides by all dataset items, so a run that crashes halfway cannot look good by skipping items.
- Compare matches items by key. A missing result in the head run counts as a failure, so deleting or crashing on hard items cannot improve the score.
- A scorer that disappears from the head run fails the comparison. Otherwise a change could pass by removing the scorer that would have caught it.
- The default limits (5 points of pass rate, 0.10 of a scorer mean) are deliberately loose enough to ignore noise from a small dataset and can be tightened per call. Latency and cost limits are off by default because they vary between machines.
- A scorer that throws is recorded as a failed score with the reason, so one broken scorer does not lose the whole run.
- Limits: 500 items or results per request, 5,000 per dataset or run, 20 scorers per item.

**Known limits**
- LLM judge scores vary between calls, so small differences are noise. Use a dataset of enough items and a limit larger than the noise.
- Datasets are plain lists. There is no versioning, so changing an item changes what old runs mean. Add new items under new keys when you can.