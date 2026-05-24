# Interpretation

## Current Understanding

ShipShape is a time-boxed production codebase audit and improvement project for the `US-Department-of-the-Treasury/ship` repository. The work is not to build a new product feature. The core objective is to orient in an unfamiliar TypeScript monorepo, measure its health across required engineering categories, implement measurable improvements, and produce reproducible proof for each result.

The project has two major phases:

- Audit first: complete orientation, then produce a written audit report with baseline measurements, methodology, weaknesses, and severity ranking before making fixes.
- Implementation second: improve each required category using targeted changes, before/after measurements under identical conditions, passing tests, and written reasoning.

The PRD frames the repository as a React/Vite frontend, Express backend, PostgreSQL database, shared TypeScript package, Playwright E2E test suite, WebSocket/Yjs real-time collaboration layer, and Docker/Terraform deployment setup. The codebase's central architectural decision is a unified document model where issues, wiki pages, projects, and sprints share a documents table with a `document_type` discriminator.

The assignment is evidence-driven across 8 required categories, including Security Audit as Category 8. Deliverables must include raw or reproducible measurements, reports, documentation, a security probe tool, deployment, and communication artifacts. The audit report is a pass/fail gate, and project completion is required for Austin admission.

## Clear Requirements

### Orientation

- Complete the Appendix: Codebase Orientation Checklist before auditing.
- Get the repository running locally and document setup steps, including gaps in the README.
- Read repository documentation, the `shared/` package, database schema, request flow, real-time collaboration implementation, TypeScript configuration, test infrastructure, Docker configuration, Docker Compose setup, Terraform configuration, and CI/CD configuration if present.
- Produce orientation notes that become part of the final submission.
- Create or include an architecture diagram showing how `web/`, `api/`, and `shared/` relate.
- Trace at least one user action from React through API route, middleware, database query, and response.
- Identify 3 strong architectural decisions, 3 weak points, onboarding guidance, and the first scaling bottlenecks.

### Audit Phase

- Submit a written audit report within the audit phase.
- Do not fix issues during the audit phase. Diagnosis comes before treatment.
- For each required category, document:
  - measurement methodology, tools, and commands
  - concrete baseline numbers
  - specific weaknesses or opportunities
  - severity or impact ranking
- Preserve raw measurement outputs where useful for reproducibility.
- Non-product instrumentation needed for audit measurement may be added before the written audit report, including coverage tooling, bundle analyzer configuration, seed scripts, benchmark helpers, and the required security probe tool.

### Category 1: Type Safety

- Measure explicit `any`, type assertions using `as`, non-null assertions, `@ts-ignore`, `@ts-expect-error`, untyped parameters, and implicit `any` issues.
- Inspect `tsconfig.json` strict settings.
- If strict mode is disabled, run `tsc --strict --noEmit` and count errors.
- Break down violations by `web/`, `api/`, and `shared/`, and by violation type.
- Identify the 5 most violation-dense files and explain why they matter.
- Improvement target: eliminate 25% of type safety violations with meaningful types and functionality preserved. Replacing `any` with `unknown` without proper narrowing does not count.

### Category 2: Bundle Size

- Build the production frontend and record total output size.
- Generate a bundle visualization treemap using a suitable analyzer.
- Identify largest chunks, largest dependencies, unused dependencies, and code splitting opportunities.
- Improvement target: reduce total production bundle size by 15%, or implement code splitting that reduces the initial page load bundle by 20%, without removing functionality.

### Category 3: API Response Time

- Seed realistic data volume: at least 500 documents, 100 issues, 20 users, and 10 sprints.
- Identify the 5 most important API endpoints by tracing common frontend user flows.
- Benchmark endpoints with P50, P95, and P99 response times.
- Test concurrent load at 10, 25, and 50 simultaneous connections using a load testing tool such as `autocannon`, `k6`, or `hey`.
- Identify the slowest endpoints and hypothesize root causes.
- Improvement target: reduce P95 response time by 20% on at least 2 endpoints under identical benchmark conditions.

### Category 4: Database Query Efficiency

- Enable PostgreSQL query logging.
- Execute 5 common user flows: load main page, view a document, list issues, load sprint board, and search content.
- Count total queries for each flow.
- Run `EXPLAIN ANALYZE` on the slowest queries.
- Check for missing indexes by comparing `WHERE` clauses to existing indexes.
- Identify N+1 query patterns.
- Improvement target: reduce total query count by 20% on at least one user flow, or improve the slowest query by 50%, with before/after `EXPLAIN ANALYZE` output.

### Category 5: Test Coverage and Quality

- Run the full Category 5 audited suite with `pnpm audit:tests`; root `pnpm test` is not sufficient because it currently runs API Vitest only.
- Read test files and catalog covered user flows.
- Run each audited suite 3 times with Playwright audit retries disabled to identify flaky tests.
- Map critical flows, including document CRUD, real-time sync, auth, sprint management, issue lifecycle, and file upload, against `audit/test-flow-map.json`.
- If coverage tooling is not configured, configure it and report line and branch coverage per package. Coverage must come from full coverage runs, not passing-subset fallbacks.
- Improvement target: add meaningful tests for 3 previously untested critical paths, or fix 3 flaky tests with documented root cause analysis. Each new test must include a comment explaining the regression risk it mitigates.

### Category 6: Runtime Error and Edge Case Handling

- Monitor browser console errors and warnings during normal usage.
- Test network disconnect and reconnect while editing collaboratively.
- Test malformed input, including empty forms, extremely long text, special characters, and HTML/script injection.
- Test concurrent editing edge cases with two users editing the same document field.
- Test under 3G network throttling and record hangs, silent failures, and missing loading states.
- Check server logs for unhandled errors during these scenarios.
- Improvement target: fix 3 error handling gaps. At least one fix must address a real user-facing data loss or confusion scenario. Each fix needs reproduction steps, before/after behavior, and screenshot or recording evidence.

### Category 7: Accessibility Compliance

- Run Lighthouse accessibility audits on every major page and record each score.
- Run an automated scanner such as `axe-core`, `pa11y`, or the axe browser extension.
- Categorize violations by Critical, Serious, Moderate, and Minor severity.
- Test full keyboard navigation using Tab, Enter, Escape, and arrow keys.
- Test with a screen reader such as VoiceOver or NVDA.
- Check color contrast ratios against WCAG 2.1 AA.
- Improvement target: improve the lowest Lighthouse accessibility score by at least 10 points, or fix all Critical and Serious violations on the 3 most important pages, with before/after Lighthouse reports or axe scan output.

### Category 8: Security Audit

- Build a runnable security probe tool as a required deliverable.
- The probe must actively test a live application across at least 4 attack surfaces:
  - authentication and session handling
  - WebSocket message validation
  - input sanitization
  - dependency vulnerabilities
- The probe must test for weak session tokens, missing token expiry, unauthenticated route access, privilege escalation between user roles, malformed or oversized WebSocket messages, unexpected WebSocket message types, XSS, SQL injection, excessively long input, stored and reflected vectors, and high or critical npm audit CVEs.
- The probe must produce a structured JSON or markdown report with findings, severity ratings, and reproduction steps.
- The probe must be runnable by a grader against a fresh app instance with a single command.
- Manual security review must cover CORS and CSP configuration, environment variable and secret handling, rate limiting, and verbose error leakage.
- Improvement target: fix at least 2 verified vulnerabilities with before/after proof. Each fix must include vulnerability class, reproduction steps, applied fix, and evidence that the fix works.

### Implementation Phase

- Implement measurable improvements in every required category.
- Every improvement must include reproducible before/after proof run under identical conditions.
- Existing tests must still pass. Broken tests must be fixed with justification or the associated change reverted.
- For each improvement, document what changed, why the original code was suboptimal, why the approach is better, and tradeoffs made.
- Cosmetic-only changes do not count toward improvement targets.
- Use commit discipline. Each improvement should be isolated in its own branch or clearly separated commit.

### Final Submission

- Final submission is due Sunday at 11:59 PM Central Time.
- Submit a forked GitHub repository with improvements and setup guide.
- Include the audit report with baselines for all required categories.
- Include improvement documentation for each category with before measurements, root cause, fix description, after measurements, and reproducibility proof.
- Include a discovery write-up with 3 things learned, code references, explanation, and future application.
- Include a 3 to 5 minute demo video showing audit findings and before/after improvements.
- Include AI cost analysis with spend and reflection on AI tool effectiveness.
- Deploy the improved application publicly.
- Provide a live site link and test credentials that let stakeholders or graders access and verify the deployed application.
- Share a social post about the audit and tag `@GauntletAI`.

## Constraints

- The target codebase and stack are fixed. The project should improve the existing Ship application rather than replace its architecture.
- Existing repository patterns should guide implementation decisions.
- The audit report is a hard pass/fail gate before implementation.
- Audit-phase instrumentation must support measurement or probing only; it must not change product behavior, mask real failures, or implement category improvements before the audit report.
- Measurement must use realistic app behavior and data volume, not empty or fake-only scenarios.
- The API benchmark and database query work require identical before/after conditions.
- Type safety improvements must use accurate types and proper narrowing.
- Bundle improvements must not remove functionality.
- Security probe results must come from active testing of the running application, not only static scanning.
- The security probe must be usable by a grader with one command against a fresh instance.
- Test additions must protect real user or system risks, not just assert that pages render.
- Error-handling fixes require reproduction evidence and before/after behavior.
- Accessibility evaluation requires both automated and manual checks.
- The deployment target is flexible unless later stakeholder guidance says otherwise; the required outcome is an accessible deployed site link plus credentials for stakeholder testing.
- Human acceptance checklist items in `reqs/WORKFLOW.md` are controlled by a human unless explicitly requested otherwise.

## Areas for Expansion

- Define a standard artifact layout for raw audit outputs, benchmark logs, screenshots, reports, and final written documents.
- Add reusable measurement scripts for type safety counts, bundle analysis, API benchmarks, query counting, accessibility scans, and security probe execution.
- Add deterministic seed data fixtures that support both benchmark reproducibility and grader setup.
- Add CI jobs for measurement regression checks where runtime and external service dependencies make that practical.
- Expand the security probe into a maintained test harness with configuration for base URL, credentials, roles, and report output path.
- Add an accessibility regression workflow that combines axe scans with keyboard-navigation smoke tests.
- Add report-generation tooling to reduce manual transcription errors in audit and improvement documentation.
- Document deployment options and required environment variables for the public deployed application.

## Open Questions

- None

## Change Notes

- 2026-05-22: Moved Q-008 into `reqs/SPEC.md` as a spec-owned implementation organization question.
- 2026-05-22: User confirmed audit-phase non-product instrumentation is allowed before the written audit report, as long as it supports measurement or probing and does not change product behavior or implement fixes.
- 2026-05-22: User clarified from prior stakeholder PRDs that the deployment requirement is satisfied by providing a live site link and test credentials for stakeholder access; no specific deployment provider is required by interpretation.
- 2026-05-22: Kept the PRD-backed security requirement to test privilege escalation between user roles, and moved the unresolved role-selection fallback question into `reqs/SPEC.md`.
- 2026-05-22: Bootstrapped downstream workflow artifacts and moved Q-003 and Q-004 into `reqs/SPEC.md` under `Open Spec Questions`.
- 2026-05-22: Removed concrete accessibility page selection as an interpretation blocker; `SPEC.md` should define the selection rule, and `PLAN.md` should identify concrete routes/pages after repo inspection.
- 2026-05-22: Removed artifact file names and repository locations as an interpretation blocker; concrete artifact layout should be specified during `SPEC.md` generation.
- 2026-05-22: Confirmed the authoritative final submission deadline is Sunday at 11:59 PM Central Time.
- 2026-05-22: Confirmed the project has 8 required categories, including Security Audit as Category 8, after the PRD typo was corrected.
- 2026-05-22: Replaced the starter interpretation with a PRD digest covering current understanding, clear requirements, constraints, expansion areas, and open questions from `reqs/PRD.md`.
