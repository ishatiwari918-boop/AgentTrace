SET work_mem = '64MB';
SELECT id AS pid FROM projects WHERE name = 'bigtest' \gset

\echo Q1 newest 50 traces
EXPLAIN (ANALYZE, BUFFERS)
SELECT trace_id, name, start_time, end_time, status
FROM spans
WHERE project_id = :pid AND parent_id IS NULL
ORDER BY start_time DESC
LIMIT 50;

\echo Q2 one trace
EXPLAIN (ANALYZE, BUFFERS)
SELECT * FROM spans
WHERE project_id = :pid AND trace_id = 't_60000'
ORDER BY start_time;

\echo Q3 daily stats last 7 days
EXPLAIN (ANALYZE, BUFFERS)
SELECT date_trunc('day', start_time) AS day,
       count(*) FILTER (WHERE parent_id IS NULL) AS traces,
       avg(EXTRACT(EPOCH FROM (end_time - start_time)) * 1000) FILTER (WHERE parent_id IS NULL) AS avg_ms,
       sum(cost_usd) AS cost,
       count(*) FILTER (WHERE status = 'error') AS errors
FROM spans
WHERE project_id = :pid AND start_time >= now() - interval '7 days'
GROUP BY 1
ORDER BY 1;

\echo Q4 newest 50 errors
EXPLAIN (ANALYZE, BUFFERS)
SELECT trace_id, name, error, start_time
FROM spans
WHERE project_id = :pid AND status = 'error'
ORDER BY start_time DESC
LIMIT 50;