# API Benchmark Methodology

Command: `node audit/scripts/api-benchmark.mjs --phase category3-before`

The script logs into the real API with local seed credentials, requires a latest seed artifact for the same phase, discovers a stable audit wiki document from `GET /api/documents?type=wiki`, and benchmarks 5 common-flow endpoints at 10, 25, and 50 concurrent connections using `autocannon`.

Each endpoint/concurrency pair runs 3 iteration(s) of 50 request(s), with 5 warmup request(s) discarded before measurement. Percentiles are calculated from successful per-request latency samples. Any non-2xx response, transport error, timeout, or response mismatch marks the category incomplete instead of allowing fast failures to appear as performance wins.
