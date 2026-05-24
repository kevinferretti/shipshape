# Test Audit Methodology

Command: `node audit/scripts/run-tests-audit.mjs --phase baseline`

The suite runs API Vitest, web Vitest, and Playwright E2E 1 times for baseline flake detection. Test commands emit structured JSON artifacts so pass/fail counts, runtimes, and flaky tests are derived per test instead of from aggregate console text.

API tests use `AUDIT_TEST_DATABASE_URL` when provided, or `postgres://ship:ship_dev_password@localhost:5433/ship_test` by default, so test cleanup does not truncate the seeded benchmark database.

Playwright uses `audit/playwright.audit.config.ts`, which preserves the application E2E fixture setup but disables retries and pins the worker count to `2` by default. Retries are disabled because retry-passed tests would hide flakiness in audit metrics.

Critical-flow coverage is evaluated from `audit/test-flow-map.json`. A flow is reported as zero coverage only when none of its mapped test files exist with executable test definitions. Per-run pass/fail status for the mapped tests is preserved separately in `metrics.json`.

Coverage percentages come only from full API and web Vitest coverage commands. The audit no longer substitutes passing-subset coverage when the full suite fails; that would produce non-comparable coverage values.
