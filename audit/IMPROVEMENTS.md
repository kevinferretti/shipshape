# Audit Improvements

## Category 3: API Response Time

### Measurement Artifacts

- Before seed: `audit/artifacts/category3-before/seed-2026-05-24T20-32-01-808Z-11c47310`
- Before benchmark: `audit/artifacts/category3-before/api-2026-05-24T20-32-09-077Z-11c47310`
- After seed: `audit/artifacts/category3-after/seed-2026-05-24T20-35-56-138Z-11c47310`
- After benchmark: `audit/artifacts/category3-after/api-2026-05-24T20-36-25-961Z-11c47310`

### Identical Benchmark Conditions

- API build/start: `pnpm run build:api`, then `pnpm --filter @ship/api start`
- Server env: `DATABASE_URL=postgres://ship:ship_dev_password@localhost:5433/ship_dev`, `SESSION_SECRET=local-dev-session-secret-not-for-production`, `NODE_ENV=development`, `E2E_TEST=1`, `PORT=3000`
- Seed command: `node audit/scripts/ensure-audit-seed.mjs --phase <phase>`
- Benchmark command: `node audit/scripts/api-benchmark.mjs --phase <phase>`
- Tool/settings: `autocannon`, 10/25/50 connections, 50 requests per endpoint per repeat, 3 repeats, 5 warmup requests, pipelining 1
- Data checksum: `a51c60003d16ba2f1dfc6ff06c24d01e5e415778f274cafd0b4a2599091a926a` before and after
- Data volume: 759 documents, 104 issues, 35 sprints, 20 users before and after
- Hardware/context: local Windows x64 host, Node v24.15.0, 16 CPUs, 32213 MB RAM, same database target fingerprint in both run contexts

`E2E_TEST=1` was used for both before and after runs to keep the development rate limiter from turning a response-time benchmark into a 429 benchmark. The product code under test was still the compiled API server and real PostgreSQL database.

### 50-Connection Result Summary

| Endpoint | Before P50 | Before P95 | Before P99 | After P50 | After P95 | After P99 | P95 Reduction |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /api/search/mentions?q=Audit` | 134.9 ms | 210.9 ms | 220.1 ms | 47.8 ms | 55.2 ms | 56.1 ms | 73.8% |
| `GET /api/documents/:id` | 107.4 ms | 116.5 ms | 117.0 ms | 39.4 ms | 52.0 ms | 52.2 ms | 55.4% |
| `GET /api/dashboard/my-week` | 147.9 ms | 178.2 ms | 180.4 ms | 89.4 ms | 98.9 ms | 99.9 ms | 44.5% |
| `GET /api/issues` | 178.0 ms | 213.4 ms | 219.2 ms | 105.6 ms | 199.4 ms | 203.8 ms | 6.6% |
| `GET /api/documents?type=wiki` | 236.9 ms | 252.4 ms | 268.5 ms | 212.7 ms | 275.8 ms | 277.1 ms | -9.3% |

Target met: P95 fell by more than 20% on 3 endpoints.

### Root Cause

The common bottleneck was in `authMiddleware`. Every authenticated request checked the session, then unconditionally ran `UPDATE sessions SET last_activity = $1 WHERE id = $2`. Under the benchmark, all concurrent requests used the same login session, so 50 simultaneous read requests contended on the same `sessions` row. That added one write round trip to every read endpoint and serialized part of the request path behind row-level updates.

This was most visible on endpoints whose own route work is relatively small:

- `GET /api/search/mentions?q=Audit`: two small read queries plus session write contention, so auth overhead dominated P95.
- `GET /api/documents/:id`: one document lookup and one association lookup for the benchmark wiki document, so the shared session write was a large fraction of total latency.
- `GET /api/dashboard/my-week`: several dashboard reads, but the same session write still amplified queueing at 50 connections.

The list endpoints remained heavier because they return larger result sets and do more row shaping. I did not force a broader query or payload rewrite there because the category target was already met and those changes would carry more product-behavior risk.

### Change

`api/src/middleware/auth.ts` now updates `last_activity` only when the previous activity is more than 60 seconds old, using the same threshold already used to refresh the sliding-expiration cookie.

### Why This Is Better

The middleware still validates inactivity on every request by reading `last_activity`; it just avoids repeatedly writing the same active session row during bursts of traffic. This removes write contention from normal read-heavy request paths while preserving sliding-session behavior.

### Tradeoff

`last_activity` can now lag by up to 60 seconds during rapid repeated requests. The inactivity timeout is 15 minutes, so that lag is acceptable and bounded. Users still get a refreshed cookie and persisted activity once the threshold is crossed.

### Regression Coverage

`api/src/__tests__/auth.test.ts` now asserts both sides of the threshold:

- activity older than 60 seconds updates `last_activity` and refreshes the cookie
- activity within 60 seconds does not update `last_activity` and does not refresh the cookie
