# Core Implementation Plan

## Summary

Ship needs an audit-first hardening pass across the 8 required engineering categories in `reqs/SPEC.md`: type safety, bundle size, API response time, database query efficiency, test coverage and quality, runtime error and edge case handling, accessibility compliance, and security audit.

The implementation will create reproducible repo-local audit workflows under `audit/`, document orientation and baseline findings before product behavior changes, then make measured category improvements and preserve before/after evidence under comparable conditions.

Audit outputs will be organized around a versioned audit contract, per-run manifests, normalized deterministic metrics, an artifact index, and explicit suite-level comparability reports so baseline and after runs can be inspected without guessing whether the evidence is comparable.

Primary outputs:

- `audit/ORIENTATION.md`
- `audit/README.md`
- `audit/AUDIT_REPORT.md`
- `audit/IMPROVEMENTS.md`
- `audit/DISCOVERY.md`
- `audit/AI_COST_ANALYSIS.md`
- `audit/scripts/`
- `audit/artifacts/`
- `audit/audit-contract.yml`

The hard gate is that `audit/AUDIT_REPORT.md` must be complete for all 8 categories before product behavior improvements begin.

## Assumptions

- Local baseline work runs with Node.js 20 or newer, pnpm, Docker Compose PostgreSQL, and the root package scripts in `package.json`.
- The core package layout remains `web/` for React/Vite, `api/` for Express/PostgreSQL/WebSocket services, and `shared/` for shared TypeScript contracts.
- Audit data uses the real schema and real application routes. Existing `api/src/db/seed.ts` provides realistic sample data but may need an audit-only seed extension to satisfy the required minimums of 500 documents, 100 issues, 20 users, and 10 sprints.
- Authenticated local measurements use `dev@ship.local` and `admin123` unless setup changes those credentials.
- Dynamic route IDs for document, issue, project, sprint, and person pages are discovered from the seeded database and recorded in an audit seed manifest before scans and benchmarks.
- Public deployment uses the existing repo deployment assets unless provider constraints require a documented equivalent path.
- Core implementation work proceeds on one working branch, with logically separated commits for audit instrumentation, baseline reporting, each category improvement, documentation, deployment, and final submission work.
- Decisions from the referenced audit strategy are incorporated as local-first audit harness decisions. The strategy's larger GitLab/AWS/viewer platform is not part of the core implementation unless explicitly activated later.
- The external strategy covers 7 audit categories; the current `reqs/SPEC.md` requires 8. Security audit is treated as a first-class audit suite in the local contract, manifest, artifact, and comparability model.
- This plan is intended to satisfy the full PRD and `reqs/SPEC.md` requirements, subject to external dependencies such as deployment access, credentials, provider-specific environment variables, and any manual account or permission setup required for final public access.
- `PLAN accepted for tasking` remains human-controlled in `reqs/WORKFLOW.md`.

## Approach

### 1. Orientation And Baseline Readiness

- Create the `audit/` directory structure before producing audit outputs.
- Read and summarize the existing setup, documentation, package scripts, Docker/Docker Compose, Terraform, CI/CD if present, TypeScript configuration, test infrastructure, database schema, and request flow.
- Document the architecture relationship between `web/`, `api/`, and `shared/` in `audit/ORIENTATION.md`, including an architecture diagram.
- Trace a representative document workflow from React route `/documents/{wikiDocId}` through `UnifiedDocumentPage`, `web/src/lib/api.ts`, `/api/documents/:id` and `/api/documents/:id/content`, `authMiddleware`, PostgreSQL `documents`, response handling, and Yjs/WebSocket collaboration in `api/src/collaboration/`.
- Record at least 3 strong architectural decisions, 3 weak points, onboarding guidance, and first likely scaling bottlenecks.
- Verify the local audit baseline can run with the relevant setup commands: install, database startup, seed, migration, dev server, type check, test, and production build.

### 2. Audit Support Instrumentation

Add audit-only scripts, configuration, and documentation under `audit/` for these workflows:

- Versioned audit contract validation for `audit/audit-contract.yml`, covering audited scopes, generated-file exclusions, TypeScript project list, seed dataset expectations, benchmark settings, endpoint lists, database user flows, critical flow coverage map, accessibility pages, security probe boundaries, required deliverable mappings, evidence-pack rules, and suite-level comparability fields.
- Per-run manifest generation, including run ID, timestamp, git SHA, branch or ref, audit contract version and hash, lockfile hash, tool versions, Node/pnpm/TypeScript/PostgreSQL/Docker versions where relevant, migration hash, seed dataset ID and checksum, benchmark settings, selected routes/endpoints, relevant feature flags, and redacted environment assumptions.
- Artifact index generation for each run, with artifact paths, hashes, retention class, suite ownership, metric references, and redaction status.
- Requirement report generation that maps each required deliverable value in `reqs/SPEC.md` to deterministic metrics or marks it incomplete with a specific missing-field reason.
- Suite-level comparability report generation with binary `comparable` or `not_comparable` status per suite and exact manifest or contract differences when runs are not comparable.
- Methodology artifacts for each audit suite, describing tools, commands, scope, exclusions, assumptions, and links to raw evidence.
- Type safety counting across `web/`, `api/`, and `shared/`, including explicit `any`, `as` assertions, non-null assertions, TypeScript suppression comments, untyped parameters, strictness settings, and strict-mode error count when applicable.
- Bundle measurement for the production frontend, including total size, chunk count, largest chunks, largest dependencies, unused dependency checks, and a treemap or visual analyzer output.
- Audit seed extension and a generated seed manifest with stable IDs and counts proving the required data volume.
- Authenticated API benchmarking at 10, 25, and 50 concurrent connections with P50, P95, and P99 output.
- PostgreSQL query-count capture and `EXPLAIN ANALYZE` capture for the required user flows.
- Test repetition and coverage collection, including a 3-run flake check.
- Browser runtime and edge-case log capture with Playwright, including console output, server output, network disconnect/reconnect, malformed input, concurrent editing, and 3G throttling.
- Lighthouse and axe accessibility scans, plus keyboard and screen-reader checklist capture.
- A runnable security probe that actively tests a live app and emits structured JSON or markdown findings with severity and reproduction steps, while participating in the same manifest, artifact, requirement-report, and comparability model as the other suites.

Instrumentation must stay product-neutral. It may seed, observe, benchmark, scan, or report, but it must not bypass real application paths or hide real failures.

Deterministic audit suites provide required deliverable values, pass/fail or completeness status, and comparability decisions. Findings and severity rankings are derived from stored evidence after deterministic outputs exist; they may explain, prioritize, and cite evidence, but they must not invent required table values or change comparability status.

Standardize outputs under:

- `audit/artifacts/baseline/`
- `audit/artifacts/after/`

Within each baseline or after run directory, use stable structured outputs where applicable:

- `manifest.json`
- `metrics.json`
- `artifact-index.json`
- `requirement-report.json`
- `comparability-report.json`
- `methodology.md` or suite-specific methodology markdown
- suite-specific raw evidence such as compiler output, bundle stats, benchmark JSON, query summaries, `EXPLAIN ANALYZE`, test and coverage output, runtime logs, axe/Lighthouse JSON, screenshots, and security probe reports

Do not retain secrets, raw Terraform state, auth tokens, cookies, localStorage dumps, unsanitized request headers, or unsanitized environment dumps as audit artifacts. Store sanitized summaries, hashes, and redacted manifest fields instead.

### 3. Baseline Audit Report

- Run the baseline audit for all 8 categories before product behavior improvements.
- Write `audit/AUDIT_REPORT.md` with methodology, commands, tools, baseline values, weaknesses or opportunities, severity or impact ranking, deterministic deliverable values, incomplete-field reasons where applicable, and reproducibility notes.
- Preserve raw outputs where useful for reproducibility, including command logs, analyzer output, benchmark logs, query traces, `EXPLAIN ANALYZE`, coverage output, screenshots, accessibility reports, and security probe results.
- Pin the baseline run in documentation and artifact metadata so it is easy to compare against the final after run.

### 4. Category Improvements

After the baseline audit report is complete, implement improvements category by category. For each category:

- Make scoped code changes that follow existing repo patterns.
- Run focused verification while editing.
- Rerun the matching baseline measurement under identical or clearly comparable conditions.
- Store after artifacts next to the baseline artifacts.
- Mark the after run in documentation and artifact metadata, then compare baseline versus after with suite-level binary comparability decisions.
- Document what changed, why the original code was suboptimal, why the new approach is better, and tradeoffs in `audit/IMPROVEMENTS.md`.
- Choose the specific implementation target for each category from the completed baseline audit findings. If the baseline identifies multiple viable targets, prioritize the most targeted, evidence-backed fix that can meet the required improvement threshold with clear before/after proof and low regression risk.
- If the baseline audit shows that an expected target cannot satisfy the required improvement threshold, document why in `audit/IMPROVEMENTS.md` and select a different measured weakness in the same category rather than forcing a weak or cosmetic change.

Category implementation targets:

- Type safety: use the baseline violation report to fix the densest real hotspots with accurate types and narrowing. Do not count superficial `unknown` replacements without narrowing. Target at least 25% violation reduction.
- Bundle size: use the analyzer to identify heavy chunks and dependencies, then prefer route-level lazy loading, editor/tooling split points, dependency import changes, or unused dependency removal without removing features. Target at least 15% total bundle reduction or 20% initial load reduction.
- API response time: benchmark these common-flow endpoints first, then optimize at least 2 P95 bottlenecks by 20% or more:
  - `GET /api/dashboard/my-week`
  - `GET /api/documents`
  - `GET /api/documents/:id`
  - `GET /api/issues`
  - `GET /api/search/mentions?q=project`
- Database query efficiency: capture query counts and slowest queries for these flows:
  - Load main page: `/my-week`
  - View a document: `/documents/{wikiDocId}`
  - List issues: `/issues`
  - Load sprint/team board: `/team/allocation`
  - Search content: `/api/search/mentions?q=project`
  Optimize N+1 patterns, missing indexes, query shape, or batching to meet the required query-count or slowest-query target.
- Test coverage and quality: run the suite 3 times for baseline flake detection, configure coverage if absent, and add meaningful tests for 3 previously untested critical paths or fix 3 flaky tests with root cause analysis. Each new test must include a comment explaining the regression risk it mitigates.
- Runtime error and edge case handling: reproduce and fix at least 3 error handling gaps, including at least one real user-facing data loss or confusion scenario. Capture before/after behavior and screenshot or recording evidence.
- Accessibility compliance: scan selected major pages from the current React routes in `web/src/main.tsx`:
  - `/my-week`
  - `/docs`
  - `/documents/{wikiDocId}`
  - `/issues`
  - `/projects`
  - `/team/allocation`
  - `/team/status`
  - `/settings`
  Run Lighthouse, axe, keyboard navigation checks, screen-reader smoke checks, and contrast checks. Improve the lowest Lighthouse score by at least 10 points or fix all Critical and Serious violations on the 3 most important pages.
- Security audit: build the probe around discovered auth and ownership boundaries: unauthenticated versus authenticated access, super-admin/workspace-admin/member behavior where present, cross-workspace access, and cross-user document ownership. Cover auth/session, WebSocket validation, input sanitization, dependency vulnerabilities, CORS/CSP, secrets, rate limiting, and verbose error leakage. Fix at least 2 verified vulnerabilities with before/after proof.

### 5. Decision Gates And Dependency Handling

Use explicit gates for work that cannot be fully specified before earlier evidence exists:

- Audit-driven implementation gate: do not finalize category fixes until `audit/AUDIT_REPORT.md` identifies the measured weaknesses, candidate root causes, baseline values, and evidence for that category.
- Comparability gate: do not claim an improvement met its target unless the baseline and after measurements are marked comparable for that suite, or the documentation explains the exact difference and why the evidence remains valid.
- External setup gate: deployment, public URL verification, provider credentials, API keys, domain configuration, and any account permissions must be tracked as prerequisites with owner, required value, validation command, and fallback or blocked status.
- Security probe gate: checks that require live credentials, user-role fixtures, or provider-specific configuration must be represented in the security probe config and documented if unavailable locally.
- Manual evidence gate: screen-reader checks, demo video recording, social post publication, and any manual deployment-console setup must be listed in final submission notes with the concrete completion artifact.

When a dependency is unavailable, keep implementation moving on independent local work. Record the unavailable item in `audit/README.md` or the relevant final artifact with:

- dependency name
- why it is required
- who or what must provide it
- exact environment variable, secret, permission, URL, or account setting needed
- command or action that validates it
- work that can proceed without it
- work that is blocked until it is resolved

Blocked items do not count as complete PRD requirements. If an external dependency remains unresolved at final submission time, the final documentation must state the exact blocker, the attempted command or action, the expected pass condition, and the residual PRD risk.

### 6. Final Submission Artifacts

- Complete `audit/DISCOVERY.md`, `audit/AI_COST_ANALYSIS.md`, setup guide updates, deployment notes, test credentials, demo video link or notes, public deployment link, and required social post content.
- Ensure all final artifacts are present before Sunday, May 24, 2026 at 11:59 PM Central Time.
- Keep git history organized with separated commits for audit instrumentation, baseline report, category improvements, documentation, deployment, and final submission work.

## Milestones

1. Orientation complete: `audit/ORIENTATION.md` exists with setup notes, architecture diagram, request flow, risks, onboarding guidance, and scaling bottlenecks.
2. Audit harness complete: `audit/README.md`, `audit/audit-contract.yml`, scripts, contract validation, run manifests, artifact indexes, requirement reports, comparability reports, seed manifest, methodology artifacts, and baseline output folders exist and can be rerun locally.
3. Baseline audit complete: `audit/AUDIT_REPORT.md` covers all 8 categories, required deliverable values come from deterministic evidence or explicit incomplete-field reasons, and no product behavior improvements have been made yet.
4. Improvements complete: each category meets its required improvement target with before/after evidence in `audit/artifacts/` and suite-level comparability status recorded.
5. Final submission complete: final docs, deployment evidence, credentials, demo material, and organized git history are ready for review.

## Risks

- Existing tests may already fail; baseline failures must be captured before attributing failures to later changes.
- The existing seed data may not meet required audit volume, requiring careful audit-only seed extension without masking production behavior.
- Performance numbers may vary by machine, database state, and warm/cold cache. Repeated runs or documented representative runs may be needed for fair comparison.
- Comparability can fail for legitimate reasons such as changed seed data, tool versions, benchmark settings, or environment differences. Failed comparability should be reported explicitly rather than treated as a trend.
- Type-safety fixes can fan out across shared contracts; changes should start with measured hotspots and preserve runtime behavior.
- Bundle reductions may be constrained by editor and collaboration dependencies; route/code splitting may be more realistic than dependency removal.
- Security probing must be active and reproducible while avoiding destructive changes to non-audit environments.

## Verification

- `audit/README.md` documents the exact commands and expected output locations for every audit workflow.
- `audit/audit-contract.yml` validates successfully, and validation fails clearly when a required deliverable mapping is removed.
- Baseline and after artifacts exist for all 8 required categories under `audit/artifacts/`.
- Each baseline and after run has a manifest, metrics output, artifact index, requirement report, comparability report, and methodology evidence.
- Required deliverable values in `audit/AUDIT_REPORT.md` and `audit/IMPROVEMENTS.md` cite deterministic metric or artifact sources rather than LLM-only interpretation.
- Required local verification includes `pnpm type-check`, `pnpm test`, `pnpm build`, and targeted Playwright or API tests relevant to changed behavior.
- Accessibility and runtime changes include screenshot, PNG, report, or recording evidence where applicable.
- Database changes include before/after query counts and `EXPLAIN ANALYZE` output.
- API performance changes include before/after P50, P95, and P99 results under comparable concurrency and data volume.
- Security fixes include probe output showing the verified vulnerability before and the fixed result after.
- `audit/IMPROVEMENTS.md` includes before/after tables and tradeoffs for every category.
- New audit artifacts are checked for accidental secrets, raw auth state, cookies, localStorage dumps, unsanitized headers, unsanitized environment dumps, or raw Terraform state before final submission.

## Out Of Scope

- Unrelated product features or workflow changes.
- Replacing the application stack or data model instead of improving the existing Ship application.
- Cosmetic-only changes used as evidence of improvement.
- Fake demo wiring, deterministic mocks, empty-data scenarios, or shortcuts that hide real failures.
- Future expansion work from `reqs/ENHANCEMENT_PLAN.md` unless it is explicitly activated later.
- Broad production-hardening, observability, or CI expansion beyond what is required for the specified audit and final submission.
- Building the full GitLab-triggered AWS ephemeral audit platform, long-lived audit index database, separate audit viewer app, or asynchronous LLM finding worker from the referenced audit strategy, unless that scope is explicitly activated later.
