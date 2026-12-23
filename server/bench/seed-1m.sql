DELETE FROM projects WHERE name = 'bigtest';

WITH p AS (
  INSERT INTO projects (name) VALUES ('bigtest') RETURNING id
),
gen AS (
  SELECT g,
         now() - interval '14 days'
           + (g / 8) * interval '9.68 seconds'
           + (g % 8) * interval '20 milliseconds' AS st,
         (g % 8 IN (3, 7)) AS is_llm,
         (random() < 0.02) AS bad
  FROM generate_series(0, 999999) AS g
)
INSERT INTO spans
  (project_id, trace_id, span_id, parent_id, name, kind, start_time, end_time,
   model, tokens_in, tokens_out, cost_usd, status, error)
SELECT p.id,
       't_' || (g / 8),
       's_' || g,
       CASE WHEN g % 8 = 0 THEN NULL ELSE 's_' || (g - g % 8) END,
       CASE g % 8
         WHEN 0 THEN 'answer-question'
         WHEN 1 THEN 'route-question'
         WHEN 2 THEN 'load-chunks'
         WHEN 3 THEN 'llm-route'
         WHEN 4 THEN 'retrieve-chunks'
         WHEN 5 THEN 'hybrid-search'
         WHEN 6 THEN 'corrective-filter'
         ELSE 'llm-answer'
       END,
       CASE WHEN is_llm THEN 'llm' ELSE 'chain' END,
       st,
       st + (5 + random() * 1500) * interval '1 millisecond',
       CASE WHEN is_llm THEN 'llama-3.3-70b-versatile' END,
       CASE WHEN is_llm THEN (100 + random() * 900)::int END,
       CASE WHEN is_llm THEN (50 + random() * 400)::int END,
       CASE WHEN is_llm THEN round((random() * 0.002)::numeric, 6) END,
       CASE WHEN bad THEN 'error' ELSE 'ok' END,
       CASE WHEN bad THEN 'simulated failure' END
FROM gen, p;

ANALYZE spans;

SELECT count(*) AS spans, count(DISTINCT trace_id) AS traces
FROM spans
WHERE project_id = (SELECT id FROM projects WHERE name = 'bigtest');