# Specification

## Problem Statement

The ShipShape codebase is unfamiliar and must be evaluated before changes are made. The project needs a repeatable way to quantify codebase health across 8 required engineering categories, produce baseline measurements, and identify the highest-impact weaknesses.

After the audit phase, targeted improvements must be made and measured again under comparable conditions so the before/after results can be directly evaluated. The work must be completed before Sunday at 11:59 PM Central Time.

## Goals

- Build enough understanding of the existing Ship project to explain its architecture, setup, request flow, major risks, and scaling constraints.
- Document the audit and implementation process with enough detail that another engineer or grader can follow the steps taken and reproduce the evidence.
- Make audit measurements reproducible by recording the commands, tools, environment assumptions, input data, and raw outputs used for each required category.
- Implement measurable improvements after the audit phase and compare before/after results under identical or clearly comparable conditions.
- Keep git history organized so audit instrumentation, category improvements, documentation, and final submission work are logically separated and reviewable.
- Produce the required final submission artifacts before Sunday at 11:59 PM Central Time.

## Non-Goals

- Do not build unrelated new product features.
- Do not intentionally change existing user workflows or product behavior except where required to fix verified issues in the required categories.
- Do not manipulate audit inputs, outputs, fixtures, or reporting to make the codebase appear healthier than it is.
- Do not use cosmetic-only changes as evidence of category improvement.
- Do not use fake demo wiring, empty-data scenarios, or deterministic mocks that hide real application failures.
- Do not bypass the audit-first sequence by making product behavior improvements before the written audit report is complete.
- Do not take shortcuts that weaken reproducibility, correctness, reviewability, or final submission quality.

## Core Scope

- Codebase orientation for the existing Ship application, including local setup, documentation review, architecture mapping, request-flow tracing, and notes on architectural strengths, weak points, onboarding guidance, and scaling bottlenecks.
- Audit-phase measurement for all 8 required categories: type safety, bundle size, API response time, database query efficiency, test coverage and quality, runtime error and edge case handling, accessibility compliance, and security audit.
- A written audit report produced before product behavior improvements, containing methodology, commands, baseline measurements, weaknesses, severity or impact ranking, and reproducibility notes for each required category.
- Audit-support instrumentation that does not change product behavior, including measurement scripts, coverage setup, bundle analysis tooling, seed data, benchmark helpers, query logging support, accessibility scan setup, and the required security probe tool.
- Post-audit implementation of measurable improvements in every required category, with functionality preserved and existing project patterns followed.
- Before/after proof for each improvement using comparable conditions, including raw outputs, reports, screenshots, benchmark logs, `EXPLAIN ANALYZE` output, test results, or security probe reports as applicable.
- Final submission artifacts, including setup guide updates, audit report, improvement documentation, discovery write-up, AI cost analysis with development spend and AI-effectiveness reflection, 3-5 minute demo video, public deployment link, test credentials, and required social post.

## User Stories

- As the implementer, I want clear orientation notes and architecture understanding so I can make targeted changes without guessing how the application works.
- As the implementer, I want repeatable measurement commands and preserved baseline outputs so I can prove each improvement changed real codebase behavior.
- As a reviewer or grader, I want the audit report to explain methodology, findings, severity, and evidence so I can evaluate whether the diagnosis was complete before fixes began.
- As a reviewer or grader, I want before/after documentation for each category so I can verify that improvements are measurable and comparable.
- As a reviewer or grader, I want a runnable security probe with structured output so I can test the live application against the required attack surfaces.
- As a stakeholder, I want the improved application deployed with test credentials so I can access and verify the final result.
- As a future maintainer, I want organized git history and documentation so I can understand what changed, why it changed, and how to rerun the evidence.

## Functional Requirements

- FR-001: The project must complete codebase orientation before product behavior improvements begin.
- FR-002: Orientation must cover local setup, README gaps, repository documentation, `shared/`, database schema, request flow, real-time collaboration, TypeScript configuration, test infrastructure, Docker, Docker Compose, Terraform, and CI/CD configuration when present.
- FR-003: Orientation must produce notes that can be included in the final submission.
- FR-004: Orientation must include an architecture diagram showing how `web/`, `api/`, and `shared/` relate.
- FR-005: Orientation must trace at least one user action from React through API route, middleware, database query, and response.
- FR-006: Orientation must identify at least 3 strong architectural decisions, 3 weak points, onboarding guidance, and the first likely scaling bottlenecks.
- FR-007: The audit report must be written before product behavior improvements are made.
- FR-008: The audit report must cover all 8 required categories with methodology, tools, commands, baseline measurements, weaknesses or opportunities, and severity or impact ranking.
- FR-009: Raw measurement outputs must be preserved where useful for reproducibility.
- FR-010: Audit-phase instrumentation may be added before the written audit report only when it supports measurement, seeding, benchmarking, analysis, coverage, bundle inspection, query logging, accessibility scanning, or security probing without changing product behavior.
- FR-011: Type safety auditing must measure explicit `any`, type assertions using `as`, non-null assertions, `@ts-ignore`, `@ts-expect-error`, untyped parameters, implicit `any` issues, and TypeScript strictness settings.
- FR-012: Type safety findings must be broken down by `web/`, `api/`, and `shared/`, by violation type, and by the 5 most violation-dense files.
- FR-013: Type safety improvements must eliminate at least 25% of measured violations using meaningful types and preserved functionality; replacing `any` with `unknown` without proper narrowing does not count.
- FR-014: Bundle auditing must build the production frontend, record total output size, generate a bundle visualization treemap, and identify largest chunks, largest dependencies, unused dependencies, and code splitting opportunities.
- FR-015: Bundle improvements must reduce total production bundle size by at least 15%, or reduce the initial page load bundle by at least 20% through code splitting, without removing functionality.
- FR-016: API response time auditing must use realistic seeded data with at least 500 documents, 100 issues, 20 users, and 10 sprints.
- FR-017: API response time auditing must identify the 5 most important endpoints from common frontend user flows and benchmark them with P50, P95, and P99 response times.
- FR-018: API response time auditing must test concurrent load at 10, 25, and 50 simultaneous connections and identify the slowest endpoints with likely root causes.
- FR-019: API response time improvements must reduce P95 response time by at least 20% on at least 2 endpoints under identical benchmark conditions.
- FR-020: Database query auditing must enable PostgreSQL query logging and execute the required user flows: load main page, view a document, list issues, load sprint board, and search content.
- FR-021: Database query auditing must count total queries for each required flow, run `EXPLAIN ANALYZE` on the slowest queries, check for missing indexes, and identify N+1 query patterns.
- FR-022: Database query improvements must reduce total query count by at least 20% on at least one user flow, or improve the slowest query by at least 50%, with before/after `EXPLAIN ANALYZE` output.
- FR-023: Test coverage and quality auditing must run the full Category 5 audited suite with `pnpm audit:tests`, covering API Vitest, web Vitest, and Playwright E2E; record total tests, pass/fail/skipped counts, flaky tests, and runtime; and run each audited suite 3 times with Playwright audit retries disabled to identify flakes.
- FR-024: Test coverage and quality auditing must catalog covered user flows, map critical flows against `audit/test-flow-map.json`, configure coverage reporting if absent so line and branch coverage can be reported per package, and reject passing-subset coverage as a substitute for full-suite coverage.
- FR-025: Test improvements must add meaningful tests for 3 previously untested critical paths, or fix 3 flaky tests with documented root cause analysis; each new test must include a comment explaining the regression risk it mitigates.
- FR-026: Runtime error and edge case auditing must monitor browser console output, server logs, network disconnect and reconnect during collaborative editing, malformed input, concurrent editing, and 3G network throttling.
- FR-027: Runtime error and edge case improvements must fix at least 3 error handling gaps, including at least one user-facing data loss or confusion scenario, with reproduction steps, before/after behavior, and screenshot or recording evidence.
- FR-028: Accessibility auditing must run Lighthouse accessibility audits on every selected major page and run an automated scanner such as `axe-core`, `pa11y`, or the axe browser extension.
- FR-029: Accessibility auditing must categorize violations by severity, test full keyboard navigation, test with a screen reader, and check color contrast against WCAG 2.1 AA.
- FR-030: Accessibility improvements must improve the lowest Lighthouse accessibility score by at least 10 points, or fix all Critical and Serious violations on the 3 selected most important pages, with before/after Lighthouse reports or axe scan output.
- FR-031: Security auditing must include a runnable security probe tool that actively tests a live application across authentication and session handling, WebSocket message validation, input sanitization, and dependency vulnerabilities.
- FR-032: The security probe must test weak session tokens, missing token expiry, unauthenticated route access, privilege escalation between user roles, malformed or oversized WebSocket messages, unexpected WebSocket message types, XSS, SQL injection, excessively long input, stored and reflected vectors, and high or critical npm audit CVEs, including which application features depend on each vulnerable package when that dependency impact can be determined.
- FR-033: The security probe must be runnable by a grader against a fresh app instance with a single command and must produce structured JSON or markdown findings with severity ratings and reproduction steps.
- FR-034: Manual security review must cover CORS, CSP, environment variables, secret handling, rate limiting, and verbose error leakage.
- FR-035: Security improvements must fix at least 2 verified vulnerabilities with before/after proof covering vulnerability class, reproduction steps, applied fix, and evidence that the fix works.
- FR-036: Implementation work must preserve existing functionality and follow existing repository patterns unless a documented category improvement requires a different approach.
- FR-037: Existing tests must pass after implementation, or any broken test must be fixed with justification or the associated change reverted.
- FR-038: Each category improvement must document what changed, why the original code was suboptimal, why the new approach is better, and tradeoffs made.
- FR-039: Final submission must include the improved forked GitHub repository, setup guide, audit report, improvement documentation, discovery write-up, AI cost analysis, demo video, public deployment link, test credentials, and required social post.
- FR-040: The repository must contain the scripts, configuration, templates, or documented commands needed to generate the audit report and its supporting measurement artifacts from repo-local workflows.
- FR-041: Audit-related documentation, generated reports, scripts, templates, and raw measurement artifacts must live under the root-level `audit/` directory.
- FR-042: The discovery write-up must include 3 discoveries, each with the discovered concept or pattern, file path and line range where it was found, what it does and why it matters, and how the knowledge could be applied in a future project.
- FR-043: The AI cost analysis must include development spend and a reflection on AI tool effectiveness for codebase comprehension and implementation work.
- FR-044: The demo video must be 3-5 minutes and walk through audit findings, implemented improvements, before/after measurements, and the reasoning behind the work.
- FR-045: The required social post must be drafted for X or LinkedIn, describe what was learned from auditing a government codebase, include key findings, and tag `@GauntletAI`.

### Required Audit Deliverable Values

- Type Safety audit output must include: total `any` types; total type assertions using `as`; total non-null assertions using `!`; total `@ts-ignore` and `@ts-expect-error`; whether strict mode is enabled; strict mode error count when strict mode is disabled; and the top 5 violation-dense files with counts.
- Bundle Size audit output must include: total production bundle size in KB; largest chunk with name and size; number of chunks; top 3 largest dependencies with sizes; and unused dependencies identified.
- API Response Time audit output must include 5 selected endpoints, each with P50, P95, and P99 response times in milliseconds.
- Database Query Efficiency audit output must include these 5 user flows: load main page, view a document, list issues, load sprint board, and search content. For each flow, output must include total queries, slowest query time in milliseconds, and whether an N+1 pattern was detected.
- Test Coverage and Quality audit output must include: total tests; pass, fail, and flaky counts; suite runtime in seconds; critical flows with zero coverage; and line and branch code coverage percentages per package after coverage tooling is configured when absent.
- Runtime Error and Edge Case Handling audit output must include: console errors during normal usage; server-side unhandled promise rejections; network disconnect recovery status as Pass, Partial, or Fail; missing error boundaries; and silent failures with reproduction steps.
- Accessibility Compliance audit output must include: Lighthouse accessibility score per selected page; total Critical and Serious violations; keyboard navigation completeness as Full, Partial, or Broken; color contrast failure count; and missing ARIA labels or roles with locations.
- Security Audit output must include: whether the security probe tool is runnable; auth/session vulnerabilities found with severity; WebSocket validation failures with severity; input sanitization failures with severity; high and critical dependency CVE count and list; application features that depend on vulnerable packages where determinable; CORS/CSP misconfiguration status and details; secrets exposure risk status and details; endpoints missing rate limiting; and verbose error leakage status with examples.

### Required Improvement Targets

- Type Safety: eliminate at least 25% of measured type safety violations.
- Bundle Size: reduce total production bundle size by at least 15%, or reduce the initial page load bundle by at least 20% through code splitting.
- API Response Time: reduce P95 response time by at least 20% on at least 2 endpoints.
- Database Query Efficiency: reduce total query count by at least 20% on at least one user flow, or improve the slowest query by at least 50%.
- Test Coverage and Quality: add meaningful tests for 3 previously untested critical paths, or fix 3 flaky tests with documented root cause analysis.
- Runtime Error and Edge Case Handling: fix 3 error handling gaps, with at least one involving a real user-facing data loss or confusion scenario.
- Accessibility Compliance: improve the lowest Lighthouse accessibility score by at least 10 points, or fix all Critical and Serious violations on the 3 most important pages.
- Security Audit: fix at least 2 verified vulnerabilities with before/after proof.

### Grading Criteria

- Audit Report: pass/fail gate; incomplete baseline measurements for any required category fail the audit gate regardless of implementation quality.
- Measurable improvement: 40%; each required category must hit its target with reproducible before/after measurements.
- Technical depth: 25%; fixes must demonstrate root-cause understanding rather than surface-level patches.
- TypeScript quality: 15%; new and changed code must use accurate TypeScript types, narrowing, generics, and utility types where appropriate.
- Documentation quality: 10%; reasoning, commands, evidence, and tradeoffs must be clear enough for another engineer to follow.
- Commit discipline: 10%; git history must use descriptive messages and logical separation of audit instrumentation, category improvements, documentation, and final submission work.

### Artifact Layout

- All audit-related materials must live under the root-level `audit/` directory.
- Orientation notes must be stored at `audit/ORIENTATION.md`.
- The written audit report must be stored at `audit/AUDIT_REPORT.md`.
- Category improvement documentation must be stored at `audit/IMPROVEMENTS.md`.
- The discovery write-up must be stored at `audit/DISCOVERY.md` and include the required 3 discoveries with codebase references and future-use reflections.
- The AI cost analysis must be stored at `audit/AI_COST_ANALYSIS.md` and include development spend plus reflection on AI tool effectiveness.
- Repo-local audit generation guidance must be stored at `audit/README.md`.
- Audit-support scripts must live under `audit/scripts/` unless an existing repo convention provides a better package-integrated location; if so, `audit/README.md` must link to the actual command location.
- Raw measurement artifacts, generated reports, benchmark logs, screenshots, recordings, and before/after outputs must live under `audit/artifacts/`.

### Planning Rules

- Exact accessibility routes must be selected during planning after route discovery, using the major pages and most important user workflows found in the application.
- Privilege escalation tests must use discovered role or ownership boundaries; if no role model exists, the tests must cover unauthenticated versus authenticated access and cross-user ownership boundaries.
- Implementation should use one working branch with clearly separated commits per category unless repository inspection shows an existing branch strategy that should be followed instead.

## Acceptance Criteria

- Orientation is complete and documented before audit measurements or product behavior improvements begin.
- The repository contains repo-local scripts, configuration, templates, or documented commands under `audit/` or linked from `audit/README.md` that generate the audit report and supporting measurement artifacts.
- The written audit report exists and includes baseline measurements, methodology, commands, findings, severity or impact ranking, and required audit deliverable values for all 8 categories.
- No product behavior improvements are made before the written audit report is complete.
- Each required category has a documented improvement that meets its required improvement target.
- Each improvement has before/after proof collected under identical or clearly comparable conditions.
- Raw outputs or reproducible artifacts are preserved for audit measurements, after measurements, and final proof.
- Existing tests pass after implementation, or any remaining test failure is documented with justification and linked to a deliberate decision.
- The security probe is runnable against a fresh app instance with a single command and produces structured findings.
- The improved application is publicly deployed and accessible with provided test credentials.
- Final submission artifacts are complete before Sunday, May 24, 2026 at 11:59 PM Central Time.
- Git history is organized so audit instrumentation, category improvements, documentation, and final submission work are reviewable.

## Constraints

- The target codebase and stack are fixed; the work must improve the existing Ship application rather than replace it.
- Existing repository patterns, ownership boundaries, and architecture should guide implementation decisions.
- The audit report is a hard gate before product behavior improvements.
- Audit-phase instrumentation must support measurement, seeding, benchmarking, analysis, coverage, bundle inspection, query logging, accessibility scanning, or security probing only; it must not change product behavior or mask real failures.
- Measurements must use realistic application behavior and data volume where required, not empty or fake-only scenarios.
- Before/after comparisons must be collected under identical or clearly comparable conditions.
- Improvements must preserve existing functionality.
- Type safety improvements must use accurate types and proper narrowing.
- Bundle improvements must not remove functionality.
- Security probe results must come from active testing of a running application, not static scanning alone.
- Accessibility evaluation must include both automated and manual checks.
- Error-handling fixes must include reproduction evidence and before/after behavior.
- The security probe must be usable by a grader against a fresh app instance with one command.
- Human acceptance checklist items in `reqs/WORKFLOW.md` are controlled by a human unless explicitly requested otherwise.

## Edge Cases

- If TypeScript strictness or other compiler behavior is inherited through extended configuration files, workspace package configs, generated configs, or tool defaults, the audit must resolve the effective configuration rather than relying only on naive text searches.
- If type safety violations are hidden by generated files, vendored files, build output, declaration files, or test fixtures, the audit must document what was included or excluded from counts and why.
- If strict mode is already enabled, the audit must still measure the required violation types and record the effective strictness settings.
- If coverage tooling is absent, the project must add audit-support coverage configuration without changing product behavior.
- If the repository does not expose clear user roles or permission boundaries, privilege escalation testing must cover unauthenticated versus authenticated access and cross-user ownership boundaries.
- If the application has fewer than 3 meaningful accessibility pages or workflows, the accessibility audit must document the page selection rationale and test the most representative available routes.
- If benchmark results vary materially between runs, before/after comparisons must use repeated measurements or documented representative runs under the same data volume, concurrency, hardware, and configuration.
- If realistic seed data cannot be produced using existing scripts, audit-support seed tooling may be added as instrumentation, but it must be documented and must not mask production behavior.
- If PostgreSQL query logging or `EXPLAIN ANALYZE` setup differs between local, Docker, and deployed environments, the chosen measurement environment must be documented and used consistently for before/after proof.
- If a required tool cannot run in the local environment, the blocker, fallback tool, command, and effect on measurement comparability must be documented.
- If existing tests fail before implementation begins, the baseline failure state must be recorded before deciding whether later changes caused regressions.
- If CI/CD configuration, Terraform configuration, Docker configuration, or other expected infrastructure files are absent, orientation must record the absence rather than inventing replacement infrastructure scope.
- If deployment provider constraints require environment-specific configuration, deployment changes must be limited to what is needed to provide a public live site and test credentials.
- If a security probe check cannot be executed safely or meaningfully against the local app, the skipped check must be documented with rationale and the closest safe active test that still exercises the required attack surface.

## Deferred / Expansion Scope

- Make additional improvements beyond the required improvement targets for any audit category.
- Create a more production-realistic deployment architecture for scaling, availability, observability, and operational resilience.
- Create a more government-security-oriented deployment posture, including hardened infrastructure, stricter network boundaries, secret management, security headers, audit logging, and compliance-oriented controls.
- Expand CI to run selected audit, test, accessibility, security, type safety, bundle, and benchmark checks automatically where runtime and service dependencies make that practical.

## Open Spec Questions

- None
