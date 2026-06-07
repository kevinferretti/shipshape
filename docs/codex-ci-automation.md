# Codex CI Automation Reference

This is the quick reference for Shipshape's GitLab CI automation around Codex agents, merge request reviews, issue workers, and agent-only workflows.

## Cheat Sheet

| Thing | Name or value | What it does |
| --- | --- | --- |
| Skip automated Codex MR review | `skip-codex-review/<name>` | Source branch prefix that prevents the Codex MR review and Codex review feedback jobs from running. Normal CI and human review still apply. |
| Reviewed same-project MR branch | any same-project branch except `skip-codex-review/<name>` | Runs automated Codex review and, when enabled, the review feedback worker that can arm auto-merge after a no-findings review. |
| Pipeline autofix | `codex_pipeline_autofix:merge_request` | Runs after a failed same-project MR pipeline, collects failed-job evidence, and lets Codex push a scoped fixup commit. |
| Codex issue branch | `codex/issue-<issue-iid>-<pipeline-id>-<slug>` | Branch format created by `codex_issue_worker` when it claims a GitLab issue. These get extra provenance checks before automated fixups. |
| Ready issue label | `codex:ready` | Issues with this label are eligible for the issue worker. |
| Claimed issue label | `codex:working` | Temporary label while the issue worker is implementing an issue. |
| MR-created issue label | `codex:mr-created` | Label applied after the issue worker opens or updates an MR. |
| Merged issue label | `codex:mr-merged` | Label applied by the merge labeler after the closing MR lands on `main`. |
| Blocked issue label | `codex:blocked` | Label applied when Codex cannot complete an issue or when queued sequencing should hold it. |
| Issue-worker workflow | `WORKFLOW=codex_issue` | Runs the issue worker on the default branch when the worker is enabled. |
| Skill workflow | `WORKFLOW=codex_skill` | Runs a Codex skill job, currently `CODEX_SKILL=prd-gaps`. |
| Codex runner tag | `shipshape-codex-auth` | Dedicated runner tag for jobs that can access the Codex auth pool. |
| Corepack prepare timeout | `COREPACK_PREPARE_TIMEOUT=120s` | Bounds each Corepack pnpm setup attempt so a stuck download cannot pin the Codex runner indefinitely. |
| Pipeline autofix model | `CODEX_PIPELINE_AUTOFIX_MODEL=gpt-5.5` | Model used by failed-pipeline autofix. |
| Pipeline autofix reasoning | `CODEX_PIPELINE_AUTOFIX_REASONING_EFFORT=xhigh` | Extra reasoning depth passed to Codex for failed-pipeline autofix. |

## TTFE Drill Gate

`verify:ttfe` runs in the `verify` stage for merge request pipelines and default-branch pushes. It starts a Postgres service, installs dependencies, runs API migrations, and executes:

```bash
pnpm drill ttfe
```

The job is a blocking GitLab CI job. A failed install, device authorization, webhook subscription, document creation, signed webhook receipt, SDK verification, or replay smoke exits non-zero and prevents the merge request from passing CI.

The job always publishes these artifacts for diagnosis:

- `artifacts/ttfe-drill.log`: terminal output with the pass/fail message, resource IDs, replay status, and per-stage timings.
- `artifacts/ttfe-drill.json`: redacted structured evidence with drill status, check statuses, resource IDs, replay status, and timing fields. It does not include OAuth tokens, signing secrets, session cookies, database credentials, or CI tokens.

Run the same drill locally from a migrated test database:

```bash
createdb ship_test
DATABASE_URL=postgresql://localhost:5432/ship_test pnpm --filter @ship/api db:migrate
DATABASE_URL=postgresql://localhost:5432/ship_test \
  SHIP_TTFE_EVIDENCE_PATH=artifacts/ttfe-drill.json \
  pnpm drill ttfe
```

## FleetGraph Agent Flag Matrix

`verify:fleetgraph_agent_flag_matrix` runs in the `verify` stage for merge request pipelines and default-branch pushes. It starts a Postgres service, installs dependencies, builds the shared package and SDK, runs API migrations, and executes the focused FleetGraph agent suite with:

```text
FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED=false
FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED=true
```

Both matrix entries are blocking and use `retry: 0`; a regression in either the public API action path or the legacy fallback path fails CI. Each job publishes `artifacts/fleetgraph-agent-flag-<value>.log` for 30 days.

Run the same proof locally from a migrated test database:

```bash
FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED=true \
  pnpm --filter @ship/api exec vitest run src/services/fleetgraph-actions.test.ts src/services/fleetgraph-public-api-read-path.test.ts

FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED=false \
  pnpm --filter @ship/api exec vitest run src/services/fleetgraph-actions.test.ts src/services/fleetgraph-public-api-read-path.test.ts src/routes/v1/fleetgraph-public-api-actions.test.ts
```

The flag can be removed only after the legacy direct-service action path is deleted and the FleetGraph action tests no longer need to prove rollback compatibility. Until then, keep both matrix entries required so rollout safety does not depend on a single flag state.

## Branch Names

Use `skip-codex-review/<short-name>` when an MR is intentionally low risk and the automated Codex review would add noise:

```bash
git checkout -b skip-codex-review/docs-typo
```

This branch prefix only skips:

- `codex_review:merge_request`
- `codex_review_feedback:merge_request`

It does not skip required GitLab checks, approvals, regular tests, deployment rules, or human review expectations.

Codex-created issue branches use this generated shape:

```text
codex/issue-<issue-iid>-<pipeline-id>-<issue-title-slug>
```

Example:

```text
codex/issue-42-123456-fix-login-timeout
```

Do not hand-create `codex/issue-...` branches unless you are deliberately testing the issue-worker path. The review feedback worker treats that prefix as an automation-owned branch and applies extra provenance checks.

## Automatic MR Review

`codex_review:merge_request` runs in the `verify` stage when all of these are true:

- `CODEX_AUTH_POOL_RUNNER_ENABLED=true`
- `CODEX_REVIEW_ENABLED=true`
- The pipeline source is `merge_request_event`
- The MR targets `main`
- The source branch does not start with `skip-codex-review/`

The job installs the Codex CLI, uses the dedicated `shipshape-codex-auth` runner, reviews the diff against the MR target branch, and posts or updates one GitLab MR note. It also writes:

- `codex-review.md`
- `codex-review.env`

The review job is `allow_failure: true`, so it should not block the MR by itself. The review output is still consumed by the feedback worker for every reviewed same-project MR when `CODEX_REVIEW_FIXUP_ENABLED=true`. Fork MRs can still receive the read-only review, but the feedback worker skips them because it would need permission to push fixup commits back to the source branch.

## Pipeline Autofix Worker

`codex_pipeline_autofix:merge_request` runs in the final `triage` stage with `when: on_failure`. It is gated by:

- `CODEX_AUTH_POOL_RUNNER_ENABLED=true`
- `CODEX_PIPELINE_AUTOFIX_ENABLED=true`
- The pipeline source is `merge_request_event`
- The MR targets `main`
- The MR source project is the same GitLab project
- The workflow is not `codex_issue` or `codex_skill`

The job uses the trusted `scripts/codex-pipeline-autofix-worker.sh` from the MR target branch. The bootstrap MR that first introduces this worker can skip autofix until the script exists on `main`; later MRs do not execute an untrusted source-branch copy of the worker.

When a blocking job fails, the worker fetches failed-job metadata, traces, and artifacts through the GitLab API, stores them under `.codex-pipeline-autofix-evidence/`, and prompts Codex to diagnose and make a scoped fix. The worker refuses to run on MRs that change `.gitlab-ci.yml` or `scripts/codex-*.sh`, and it refuses to commit generated changes to those protected automation controls. The default model profile is:

```text
CODEX_PIPELINE_AUTOFIX_MODEL=gpt-5.5
CODEX_PIPELINE_AUTOFIX_REASONING_EFFORT=xhigh
```

If Codex changes files, the wrapper verifies `git diff --check`, commits with a signed `Codex-Pipeline-Autofix-*` marker, force-pushes with lease to the same MR branch, and posts a GitLab note containing the diagnosis, fix summary, verification, and residual risk. It refuses stale branches and caps retries with `CODEX_PIPELINE_AUTOFIX_MAX_LOOPS`, which defaults to `2`. If Codex decides no repository change is appropriate, the worker posts the diagnosis summary without pushing.

For `codex/issue-...` branches, pipeline autofix also validates the signed issue-worker provenance marker before it can push. Default-branch pipeline failures are intentionally not patched directly; create a follow-up MR for those.

## Review Feedback Worker

`codex_review_feedback:merge_request` runs for reviewed MRs targeting `main`. It is gated by:

- `CODEX_AUTH_POOL_RUNNER_ENABLED=true`
- `CODEX_REVIEW_ENABLED=true`
- `CODEX_REVIEW_FIXUP_ENABLED=true`
- MR target branch is `main`
- Source project ID matches the current project ID
- Source branch does not start with `skip-codex-review/`

The feedback worker reads the Codex review artifacts and requires a same-project source branch it can safely push back to. The job is still created for protected automation changes, but it exits cleanly before running Codex fixups so the MR stays in the human-review path:

- `.gitlab-ci.yml`
- `scripts/codex-auth-pool.sh`
- `scripts/codex-issue-worker.sh`
- `scripts/codex-mr-review.sh`
- `scripts/codex-mr-feedback-worker.sh`
- `scripts/codex-skill-prd-gaps.sh`

For `codex/issue-...` branches, it also validates the signed issue-worker provenance marker in the MR description before it can arm auto-merge or push a fixup commit.

If the review has no findings, it arms auto-merge. If the review has findings, the worker lets Codex apply scoped fixup commits and pushes them back to the same branch. It repeats up to `CODEX_REVIEW_FIXUP_MAX_LOOPS`, which defaults to `2`, before allowing the MR to proceed.

## Issue Worker

`codex_issue_worker` runs from the default branch when:

- `CODEX_AUTH_POOL_RUNNER_ENABLED=true`
- `WORKFLOW=codex_issue`
- `CODEX_ISSUE_WORKER_ENABLED=true`
- The pipeline source is `schedule`, `api`, `trigger`, or `web`
- The pipeline branch is the default branch

The worker:

1. Finds an open issue labeled `codex:ready`.
2. Moves it to `codex:working`.
3. Creates a branch named `codex/issue-<issue-iid>-<pipeline-id>-<slug>`.
4. Runs Codex with workspace write access.
5. Commits the result as `codex: address issue #<iid>`.
6. Pushes the branch.
7. Opens or updates a merge request targeting the configured issue target branch.
8. Moves the issue to `codex:mr-created`.

The MR description includes a signed provenance marker. The review feedback worker uses that marker to make sure it only edits branches created by the trusted issue worker.

## Issue Sequencing

`codex_issue_merge_labeler` runs on pushes to the default branch, even when post-merge verification fails. It marks issues as `codex:mr-merged` when their closing MR has landed.

When `CODEX_ISSUE_SEQUENCE_ENABLED=true`, the labeler can also promote the next blocked issue by removing `codex:blocked` and adding `codex:ready`. See [Codex Issue Sequencing](./codex-issue-sequencing.md) for the ordering rules and optional `CODEX_ISSUE_SEQUENCE_LABEL`.

## Codex Skill Jobs

`codex_skill` runs when:

- `CODEX_AUTH_POOL_RUNNER_ENABLED=true`
- `WORKFLOW=codex_skill`
- `CODEX_SKILL=prd-gaps`

The current skill reads `PRD_PATH` and writes the artifact configured by `SKILL_OUTPUT_ARTIFACT`. The default values are:

```text
PRD_PATH=reqs/PRD.md
SKILL_OUTPUT_ARTIFACT=artifacts/prd-gaps.md
```

## Auth Pool And Runners

Agent jobs use the dedicated `shipshape-codex-auth` runner tag. Keep this runner separate from general-purpose runners because it mounts the Codex auth pool into job containers.

The main safety switch is:

```text
CODEX_AUTH_POOL_RUNNER_ENABLED=true
```

Leave it `false` until the dedicated runner is registered, online, locked down, and seeded with healthy auth slots. See [Codex ChatGPT Auth Pool](./codex-auth-pool.md) for runner setup, slot seeding, and failure behavior.

CI sets `COREPACK_ENABLE_DOWNLOAD_PROMPT=0` and prepares pnpm through `scripts/ci-prepare-pnpm.sh`. The helper uses the root `packageManager` version, bounds each Corepack attempt with `COREPACK_PREPARE_TIMEOUT`, retries once by default, and falls back to `npm install --global pnpm@<version>` before failing. If package-manager registry access is unavailable, the job should fail quickly and release the runner instead of leaving queued Codex jobs blocked behind setup.

## Deployment And Audit Interaction

Agent workflows are intentionally kept away from deployment paths:

- Lite and OVH deployment rules skip pipelines where `WORKFLOW` is `codex_issue` or `codex_skill`.
- Manual audit jobs also skip those agent workflows.
- Regular production deploy runs from the default branch unless `OVH_CD_ENABLED=false` is set.

This means issue-worker and skill pipelines can run agent automation without accidentally deploying application changes.

## Common Actions

Run a simple MR without automated Codex review:

```bash
git checkout -b skip-codex-review/my-small-change
git push -u origin skip-codex-review/my-small-change
```

Queue an issue for the worker:

```text
Add the `codex:ready` label to the GitLab issue.
```

Run the issue worker manually from GitLab CI:

```text
Branch: main
Variables:
  WORKFLOW=codex_issue
  CODEX_ISSUE_WORKER_ENABLED=true
```

Run the PRD gaps skill manually from GitLab CI:

```text
Branch: main
Variables:
  WORKFLOW=codex_skill
  CODEX_SKILL=prd-gaps
  PRD_PATH=reqs/PRD.md
  SKILL_OUTPUT_ARTIFACT=artifacts/prd-gaps.md
```
