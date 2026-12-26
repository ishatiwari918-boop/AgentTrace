CREATE TABLE IF NOT EXISTS projects (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id          SERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key_hash    TEXT NOT NULL UNIQUE,
  key_prefix  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS spans (
  id          BIGSERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  trace_id    TEXT NOT NULL,
  span_id     TEXT NOT NULL,
  parent_id   TEXT,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'chain',
  start_time  TIMESTAMPTZ NOT NULL,
  end_time    TIMESTAMPTZ NOT NULL,
  input       JSONB,
  output      JSONB,
  model       TEXT,
  tokens_in   INT,
  tokens_out  INT,
  cost_usd    NUMERIC(12, 6),
  status      TEXT NOT NULL DEFAULT 'ok',
  error       TEXT,
  metadata    JSONB NOT NULL DEFAULT '{}',
  UNIQUE (project_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_spans_project_trace ON spans (project_id, trace_id);
CREATE INDEX IF NOT EXISTS idx_spans_project_time  ON spans (project_id, start_time DESC);

CREATE TABLE IF NOT EXISTS ingest_queue (
  id          BIGSERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  payload     JSONB NOT NULL,
  span_count  INT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE ingest_queue ADD COLUMN IF NOT EXISTS attempts   INT NOT NULL DEFAULT 0;
ALTER TABLE ingest_queue ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE TABLE IF NOT EXISTS dead_letter (
  id          BIGSERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  payload     JSONB NOT NULL,
  span_count  INT NOT NULL,
  attempts    INT NOT NULL,
  last_error  TEXT,
  queued_at   TIMESTAMPTZ NOT NULL,
  failed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_spans_project_time_cover2
  ON spans (project_id, start_time)
  INCLUDE (end_time, parent_id, status, cost_usd, tokens_in, tokens_out);

DROP INDEX IF EXISTS idx_spans_project_time_cover;

  CREATE TABLE IF NOT EXISTS users (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_id INT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects (owner_id);
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS datasets (
  id          SERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS dataset_items (
  id          BIGSERIAL PRIMARY KEY,
  dataset_id  INT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  item_key    TEXT NOT NULL,
  input       JSONB NOT NULL,
  expected    JSONB,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, item_key)
);

CREATE TABLE IF NOT EXISTS eval_runs (
  id          BIGSERIAL PRIMARY KEY,
  project_id  INT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  dataset_id  INT NOT NULL REFERENCES datasets(id) ON DELETE CASCADE,
  label       TEXT,
  status      TEXT NOT NULL DEFAULT 'running',
  config      JSONB NOT NULL DEFAULT '{}',
  summary     JSONB,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_dataset ON eval_runs (dataset_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_project ON eval_runs (project_id, id DESC);

CREATE TABLE IF NOT EXISTS eval_results (
  id          BIGSERIAL PRIMARY KEY,
  run_id      BIGINT NOT NULL REFERENCES eval_runs(id) ON DELETE CASCADE,
  item_key    TEXT NOT NULL,
  output      JSONB,
  scores      JSONB NOT NULL DEFAULT '{}',
  trace_id    TEXT,
  latency_ms  INT,
  cost_usd    NUMERIC(12, 6),
  error       TEXT,
  UNIQUE (run_id, item_key)
);