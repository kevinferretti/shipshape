# ShipShape Audit Platform

This directory contains the repo-native audit platform around the existing deterministic harness in `audit/scripts`.

The suite scripts remain the measurement layer. The platform packages validate, normalize, persist, index, compare, display, and synthesize findings from the artifacts those scripts emit.

For PRD before/after proof, use [BEFORE_AFTER_WORKFLOW.md](BEFORE_AFTER_WORKFLOW.md). That workflow creates baseline and after measurement worktrees, records `product_git_sha` separately from `audit_harness_git_sha`, and compares only runs produced by the same harness and contract.

## Packages

| Package | Purpose |
| --- | --- |
| `@ship/audit-schema` | Shared TypeScript types and Zod validators for harness files and normalized audit records. |
| `@ship/audit-ingest` | Reads `audit/artifacts/**`, validates files, normalizes metrics and requirement rows, uploads S3 artifacts, and writes the audit index. |
| `@ship/audit-api` | Standalone API for run lists, run details, requirement rows, artifacts, findings, and run comparisons. |
| `@ship/audit-viewer` | Separate Vite/React viewer for audit runs and comparisons. |
| `@ship/audit-worker` | Asynchronous evidence-constrained LLM finding worker. |
| `@ship/audit-runner` | Orchestrates existing deterministic suite scripts and calls ingestion. |

## Local Dry Run

Install dependencies first:

```bash
pnpm install
```

Run one deterministic suite and ingest its latest output into the local JSON index:

```bash
pnpm audit:static
pnpm audit:ingest -- --phase baseline --suite static --write-normalized --dry-run
```

Run the platform API and viewer against the local index:

```bash
pnpm audit:platform:api
pnpm audit:platform:viewer
```

The API listens on `http://localhost:4178` by default. The viewer listens on `http://127.0.0.1:5178` and reads `VITE_AUDIT_API_URL` when set.

To enable website-triggered audit runs, run `@ship/audit-api` with GitLab project configuration. The viewer asks the API whether launching is configured; the launch panel stays hidden when these values are absent.

| Variable | Required | Purpose |
| --- | --- | --- |
| `AUDIT_GITLAB_TOKEN` | Yes | GitLab token with API access used by the audit API to list commits and create pipelines. Keep this server-side only. |
| `AUDIT_GITLAB_PROJECT_ID` | Yes | GitLab project ID or project path. |
| `AUDIT_GITLAB_API_URL` | No | GitLab API base URL. Defaults to `https://gitlab.com/api/v4`. |
| `AUDIT_GITLAB_PIPELINE_REF` | No | Branch/tag whose `.gitlab-ci.yml` should run the audit pipeline. Defaults to `main`. |
| `AUDIT_GITLAB_DEFAULT_REF` | No | Ref used for the recent commit picker. Defaults to the pipeline ref. |

The viewer calls `POST /runs` with `targetRef`, `suites`, and `phase`. Automation clients may also pass `allowIncomplete: true` to publish incomplete suite evidence without failing the orchestration job. The API resolves the target commit through GitLab, then creates a pipeline on `AUDIT_GITLAB_PIPELINE_REF` with `AUDIT_RUN_REQUESTED=true`, `AUDIT_TARGET_REF=<resolved sha>`, `AUDIT_SUITES`, and `AUDIT_PHASE`. When `allowIncomplete` is true, it also sets `AUDIT_ALLOW_INCOMPLETE=1`. The GitLab job rule for API-created launcher pipelines runs `audit:manual` automatically only when `AUDIT_RUN_REQUESTED` is true.

For the static S3 viewer, set `AUDIT_VIEWER_API_URL` while publishing so the generated viewer knows where to send launch requests. The hosted AWS viewer uses the same-origin `/api` path by default. Without that API URL, the static viewer still renders historical audit data but hides the launch panel.

GitLab also auto-deploys the static viewer shell when `AUDIT_VIEWER_DEPLOY_ENABLED=true` and changes land on either the default branch or `AUDIT_VIEWER_DEPLOY_BRANCH`. That deploy updates the viewer app and assets only; it deliberately leaves `/data` alone so historical audit run data continues to be owned by `audit:manual` publishing. API changes build `audit/Dockerfile.api`, push the image to ECR, and deploy the low-traffic audit API host through SSM when `AUDIT_API_DEPLOY_ENABLED=true`.

To orchestrate all current suites locally:

```bash
pnpm audit:run -- --phase baseline --suites all --ingest-dry-run
```

The command above still runs real deterministic suites. It does not provision AWS and does not upload artifacts.

## Test Coverage And Quality

Category 5 uses `pnpm audit:tests`, not root `pnpm test`, as the audited suite. Root `pnpm test` currently runs API Vitest only, while `pnpm audit:tests` runs API Vitest, web Vitest, and Playwright E2E three times with structured JSON output by default.

CI jobs that are not proving the PRD performance contract can run a bounded profile by setting `AUDIT_TEST_REPEAT_COUNT=2`, `AUDIT_TEST_INCLUDE_E2E=false`, and `AUDIT_TEST_REQUIRE_E2E=false`. That profile records structured API/web Vitest, API/web flake detection, and coverage artifacts, but its test artifact is intentionally incomplete for full PRD evidence. Set `AUDIT_TEST_*_TIMEOUT_MS` values to fail hung commands with artifacts instead of waiting for the outer GitLab job timeout.

The Playwright audit run uses `audit/playwright.audit.config.ts`, which keeps the normal isolated E2E fixture setup but disables retries. `AUDIT_PLAYWRIGHT_WORKERS` is treated as the total browser worker budget; when `AUDIT_PLAYWRIGHT_SHARDS` is greater than 1, the audit runner splits that budget across concurrent Playwright shard processes. Critical-flow coverage is evaluated from `audit/test-flow-map.json`, and MR-oriented CI can set `AUDIT_TEST_E2E_SCOPE=critical-flow` plus `AUDIT_TEST_E2E_REPEAT_COUNT=1` to avoid running the full browser suite twice in the blocking path.

For Category 3 API response-time runs, run the seed suite before the API suite so the API benchmark can record and compare the exact seeded data fingerprint:

```bash
pnpm audit:seed -- --phase baseline
pnpm audit:api -- --phase baseline
```

The API benchmark uses `autocannon`, captures per-request latency samples, records the exact endpoint paths and seed checksum, and marks the category incomplete if any benchmarked request returns non-2xx or transport errors.

For database query efficiency runs, start the app stack with the audit Compose override so PostgreSQL statement logging and API query-event capture are enabled:

```bash
bash audit/infra/scripts/start-audit-app-stack.sh docker-compose.local.yml docker-compose.audit.yml
pnpm audit:db
```

## Audit Index Database

The audit platform uses a separate Postgres index schema. It does not use the production app migrations.

```bash
AUDIT_INDEX_DATABASE_URL=postgres://... pnpm audit:index:migrate
```

Main tables:

- `audit_runs`
- `audit_suites`
- `audit_metrics`
- `audit_artifacts`
- `audit_requirement_rows`
- `audit_comparability`
- `audit_evidence_packs`
- `audit_llm_findings`
- `audit_llm_severity_rankings`
- `audit_pinned_runs`

## Ingestion Modes

Local JSON index only:

```bash
pnpm audit:ingest -- --run-dir audit/artifacts/baseline/<run-id> --write-normalized --dry-run
```

S3 plus Postgres:

```bash
AUDIT_ARTIFACT_BUCKET=shipshape-audit-artifacts \
AUDIT_INDEX_DATABASE_URL=postgres://... \
pnpm audit:ingest -- --run-dir audit/artifacts/baseline/<run-id> --require-db --require-s3
```

Ingestion refuses to upload artifacts whose redaction status is not `sanitized` or `redacted` unless `--allow-unsanitized` is explicitly passed.

## LLM Findings

Finding synthesis is asynchronous and separate from deterministic run status.

Without an LLM provider:

```bash
pnpm audit:platform:worker -- --run-id <run-id>
```

The worker marks the run `not_configured` and writes no findings.

With AWS Bedrock:

```bash
AUDIT_LLM_PROVIDER=bedrock \
AUDIT_LLM_MODEL_ID=<bedrock-model-id> \
AWS_REGION=us-east-1 \
pnpm audit:platform:worker -- --run-id <run-id>
```

The worker sends only normalized deterministic evidence packs and validates the returned findings against `@ship/audit-schema`.

## AWS Infrastructure

Audit infrastructure is separate from production infrastructure.

Long-lived resources live in `audit/infra/long-lived`:

- Private S3 bucket for durable evidence
- Private S3 bucket and CloudFront distribution for the viewer
- Same-origin `/api` CloudFront route to a tiny EC2 audit API origin
- RDS Postgres audit index
- SQS queue for finding work
- ECS cluster and task definitions for future API/worker service expansion
- IAM roles scoped to audit artifacts, queue, Bedrock, and the database URL secret

Ephemeral audit host resources live in `audit/infra/runner-host`:

- One EC2 host per manual run
- Encrypted `gp3` root volume
- Egress-only security group by default
- IAM role for S3 status/artifact writes and database URL secret access
- User data that checks out the requested ref, installs dependencies, runs the real suite scripts, ingests artifacts, uploads status, and terminates the host

Required Terraform/GitLab variables:

| Variable | Required | Purpose |
| --- | --- | --- |
| `AUDIT_ARTIFACT_BUCKET` | Yes | Durable S3 evidence bucket. |
| `AUDIT_INDEX_DATABASE_URL_SECRET_ARN` | Yes | Secrets Manager ARN containing the Postgres URL. |
| `AUDIT_AWS_REGION` | Yes | AWS region for the audit host and artifact writes. |
| `AUDIT_TARGET_REF` | Yes | Git SHA/ref to audit. |
| `AUDIT_PHASE` | Yes | Phase label such as `baseline` or `after`. |
| `AUDIT_SUITES` | Yes | `all` or comma-separated suite IDs. |
| `AUDIT_CONTRACT_VERSION` | Yes | Expected `audit/audit-contract.yml` version. |
| `AUDIT_RUN_REQUESTED` | No | Set by the audit API launcher so API-created pipelines run the audit job automatically. |
| `AUDIT_REPO_URL` | No | Optional non-secret clone URL fallback for direct Terraform runs. Do not use token-bearing URLs. |
| `AUDIT_INDEX_DATABASE_SSL` | No | Set to `require` for RDS or any Postgres endpoint that requires TLS. |
| `AUDIT_LLM_PROVIDER` | No | `bedrock` enables finding synthesis. |
| `AUDIT_LLM_MODEL_ID` | No | Bedrock model ID for the worker. |

The default GitLab job archives the checked-out target ref into a git bundle, uploads it to the artifact bucket, and passes that S3 URI to the audit host. This keeps GitLab credentials out of Terraform state and EC2 user data while still giving the host a real git checkout for manifest metadata.

If the database URL contains credentials, URL-encode reserved characters in the username and password before storing it in Secrets Manager.

For a low-cost sandbox, leave `db_deletion_protection = false` and `db_skip_final_snapshot = true` in the local Terraform variables so the audit index database can be destroyed quickly. For a durable shared environment, set deletion protection to true and keep final snapshots.

The manual GitLab job is web-triggered by default and uses `resource_group: shipshape-audit` so expensive audit infrastructure is not started automatically on push. API-triggered pipelines run the job automatically only when `AUDIT_RUN_REQUESTED=true`.

## Verification Commands

Schema and ingestion validation:

```bash
pnpm audit:platform:test
```

Platform build:

```bash
pnpm audit:platform:build
```

Manual cloud verification after AWS variables are configured:

1. Run `terraform -chdir=audit/infra/long-lived apply` with the required variables.
2. Create/update the `AUDIT_INDEX_DATABASE_URL_SECRET_ARN` secret.
3. Start the GitLab `audit:manual` job from the web UI with the desired variables.
4. Confirm `host-status.json` reaches `completed`.
5. Confirm S3 contains `manifest.json`, `metrics.json`, `requirement-report.json`, `comparability-report.json`, `artifact-index.json`, methodology files, and retained suite artifacts.
6. Confirm the audit API returns `/runs`, `/runs/:runId`, `/runs/:runId/requirements`, `/runs/:runId/artifacts`, `/runs/:runId/findings`, and `/compare`.
7. Confirm the viewer renders the run, requirement rows, artifacts, findings status, pins, and comparison differences.

Cloud verification cannot pass without AWS credentials, an S3 bucket, a Postgres index database, and either the default GitLab source bundle upload or a non-secret repository clone URL available to the audit host.
