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

Status: built and tested are the SDK, the ingestion API, the queue and worker (retries and a
dead-letter table), per-project rate limiting, user accounts, project and API key management,
the query API (trace list, trace detail, stats), the eval system (datasets, runs, scorers,
run comparison with a verdict) and the GitHub Action that blocks pull requests. The dashboard
is planned, and so are publishing the SDK to npm and deploying AgentTrace.

## In scope (v1)
- Nested spans (traces as trees)
- Batched, non-blocking SDK that never breaks the host app
- Reliable ingestion with retries and a dead-letter table
- User accounts, projects owned by a user, API keys that can be created and revoked
- Trace list, trace waterfall, latency/cost/error charts
- Datasets, scorers (exact match, contains, retrieval hit, LLM-as-judge, latency and cost budgets), run comparison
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
| datasets | Named lists of test items, one name per project |
| dataset_items | One test question: a stable key, the input, the expected result and metadata |
| eval_runs | One run of a dataset: label, config, status (running or finished) and the computed summary |
| eval_results | One result per item in a run: output, scores, latency, cost, optional error and trace id |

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
spans, deletes the queue rows and commits. If a batch fails, the worker falls back to
handling the requests one at a time, each inside a savepoint, so one bad request cannot
block the others. A request that fails has its attempt counter raised and its last error
saved, and it is tried again later. After 5 failed attempts it is moved to the dead_letter
table, where it stays for inspection instead of being retried forever.

Because the insert uses ON CONFLICT DO NOTHING, a request that is processed twice (for
example after a worker crash) creates no duplicate spans.

## Reliability and performance
Measured on a development laptop (details and method in benchmarks.md):
- Bulk insert: 2,911 to 21,552 spans/s, about 7x faster than one INSERT per span.
- Ingest: direct mode accepted 17,442 spans/s. Queue mode accepted 27,741 spans/s, and the
  worker drained it at about 7,800 spans/s end to end.
- Chaos test: a worker was killed 28 times while 600,000 spans were sent. None of the
  acknowledged spans were lost or duplicated.
- Query API at 1,000,000 spans (125,000 traces): trace list 9.5 ms, page 101 of the trace list
  11.0 ms, errors-only list 13.6 ms, one trace 7.5 ms, 7-day statistics 464 ms (median).

## Accounts and access
- Users register with an email and password and log in to get a 7-day token.
- Each project belongs to one user. A user can have up to 20 projects, and a project up to
  10 active API keys.
- API keys (at_ followed by 48 hex characters) are used by the SDK and the eval system. Only
  a hash and a 7-character prefix are stored, and a revoked key stops working immediately.
- User tokens are for the dashboard and for managing projects and keys.

## Query API
- Trace list: keyset pagination, newest first, with filters for status and name.
- Trace detail: all spans of a trace in tree order (a depth-first walk that tolerates loops and
  missing parents), with each span's depth and its offset from the start of the trace.
- Stats: per-day totals and latency percentiles (p50 and p95), tokens, cost and error counts.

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

## CI gate

The GitHub Action in `action/` turns the comparison into a pull request check.

- **Self-contained.** The job starts its own Postgres and AgentTrace server, runs the eval on the base commit and on the pull request commit, and compares them. There is no stored baseline to keep in sync and no deployed server or secret to manage. The cost is that the baseline is re-run on every pull request, which is why the gate uses a fast, deterministic eval.
- **Same questions for both sides.** The eval script and the dataset come from the pull request, and only the code under test changes between the two runs. A pull request that adds questions therefore cannot look like a regression.
- **Exactly one run per side.** The gate finds each run by listing the runs before and after the eval command and requires exactly one new run, so a script that creates none or several is reported as a setup error instead of comparing the wrong runs.
- **Three exit codes.** 0 means pass, 1 means a quality regression and 2 means the gate could not run, so a broken setup is never mistaken for either a pass or a regression.
- **One comment, updated in place.** The comment carries a hidden marker, so a new push updates it instead of adding another.
- **Tested before use.** The gate script runs on a laptop with the same inputs as in CI, using a toy eval first and then CodeMind.

Example results (the full write-up is in `action/README.md`):

![A pull request that passes the gate](images/eval-gate-pass.png)

![A pull request that fails the gate](images/eval-gate-fail-summary.png)

![The questions that regressed](images/eval-gate-fail-items.png)

## Known limits
- The rate limit and the login lockout are kept in memory, so each covers one API process. Several API servers would need a shared store such as Redis.
- LLM judge scores vary between calls, so small differences are noise. Use a dataset of enough items and a limit larger than the noise.
- Datasets are plain lists. There is no versioning, so changing an item changes what old runs mean. Add new items under new keys when you can.
- The CI gate uses a retrieval-only eval, because a model call on every pull request would hit provider rate limits and give answers that vary between runs. Model-based evals are run by hand.
- With a small dataset one item is a large share of the pass rate, so the gate is configured with `--max-regressions 0` as well as the default limits.

## Dashboard

The dashboard is a separate single-page app in `dashboard/` (React, TypeScript, Vite, React Router, Recharts). It only reads data through the same API.

![Overview page with traces, errors, latency and cost charts](images/dashboard-overview.png)

![Trace list with status and name filters](images/dashboard-traces.png)

![Span waterfall of one trace with an error](images/dashboard-trace-detail.png)

![Comparing two eval runs: verdict, scorer changes and regressed items](images/dashboard-eval-compare.png)

Decisions worth knowing:

- **Two kinds of credentials stay separate.** The SDK and CI gate use API keys. The dashboard uses a login token. So the dashboard cannot call `/v1/eval/*` directly; it uses read-only twins under `/v1/projects/:id/eval/*` that check the project belongs to the user. Another user's project or run returns 404.
- **CORS is an allow list.** The server only answers browsers from the origins in `CORS_ORIGINS` (default `http://localhost:5173`).
- **The waterfall is drawn from data the API prepares.** The trace endpoint returns spans already in tree order with `depth`, `offset_ms` and `duration_ms`, so the page only places bars.
- **Pagination uses the API cursor.** "Load more" sends `next_cursor`, so the list stays correct even when new traces arrive while someone is browsing.
- **Known limit:** the login token is kept in local storage, which any script on the page could read. This is acceptable for a developer tool with no third-party scripts; a hosted multi-tenant product would use an HttpOnly cookie instead.