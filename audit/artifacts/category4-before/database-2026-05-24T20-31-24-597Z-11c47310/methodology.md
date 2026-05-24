# Database Query Audit Methodology

Command: `node audit/scripts/db-query-audit.mjs --phase category4-before`

The suite logs into the real API, executes the required user flows as authenticated HTTP requests, and tags each flow with the `x-ship-audit-flow-id` header. When the API is started with `AUDIT_DB_QUERY_LOG_PATH`, the API-side PostgreSQL client records every query executed inside that flow, including duration, row count, request path, query fingerprint, and a transient parameter copy used only to rerun selected `EXPLAIN ANALYZE` statements.

The canonical audit host starts Docker Compose with `docker-compose.audit.yml`, which enables PostgreSQL statement logging and mounts `audit/tmp/db-query-events.ndjson` from the API container to the host. The durable audit artifacts retain sanitized normalized query events, fingerprint summaries, row-count snapshots, database logging settings, and selected `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` output. Raw captured parameters are not persisted as artifacts.

N+1 detection is based on repeated query fingerprints within a single flow. A fingerprint repeated at least 5 times in one flow is reported as an N+1 candidate. Missing-index candidates are inferred from selected EXPLAIN plans that contain sequential scans with filters or rows removed by filter.
