# FleetGraph

## Agent Responsibility

FleetGraph is a project intelligence agent embedded in Ship. It monitors real Ship workspace data and surfaces project risks before a user asks for them. The responsibility boundary is intentionally narrow:

- Proactively monitor in-progress issues for stale execution signals and active top-priority issues with no assignee.
- Reason on demand from the current Ship view: issue, weekly plan, weekly retro, project, program, or other document context.
- Persist FleetGraph findings and notify the relevant Ship user.
- Create durable proposed actions when a deterministic server-side action is available.
- Never mutate Ship work objects until a human approves the proposed action.
- Determine project/team roles from workspace memberships, person documents, reports-to links, issue fields, and project/program RACI fields.
- Scope on-demand chat to the current document plus directly associated Ship documents and use-case-specific supporting context.

Top-priority issue detection treats Ship `urgent` and `high` priorities as qualifying inputs and also accepts legacy `critical` values. FleetGraph finding severity may still be `critical`.

## Graph Diagram

```mermaid
flowchart TD
  START(["START"]) --> Init["initializeRun"]
  Init --> Context["fetchContext"]
  Context --> Trigger{"triggerType?"}
  Trigger -->|"proactive"| Candidates["fetchProactiveCandidates"]
  Trigger -->|"on_demand"| Classify["classifyOnDemandUseCase"]

  Candidates --> HasCandidates{"risk candidates?"}
  HasCandidates -->|"no"| Complete["completeRun"]
  HasCandidates -->|"yes"| Reason["reasonProactive"]
  Reason --> Persist["persistFindings"]
  Persist --> Complete

  Classify --> Route{"useCase"}
  Route -->|"weekly_plan_quality"| Plan["answerWeeklyPlanQuality"]
  Route -->|"retro_evidence_check"| Retro["answerRetroEvidence"]
  Route -->|"director_risk_summary"| Director["answerDirectorRisk"]
  Route -->|"contextual_chat"| Generic["answerGenericOnDemand"]
  Plan --> Complete
  Retro --> Complete
  Director --> Complete
  Generic --> Complete
  Complete --> END(["END"])
```

Node responsibilities:

| Node | Responsibility |
| --- | --- |
| `initializeRun` | Create a durable `fleetgraph_runs` row. |
| `fetchContext` | Load workspace, current document, and directly associated document context. |
| `fetchProactiveCandidates` | Query real Ship issues for stale in-progress work and unowned top-priority active work. |
| `reasonProactive` | Use OpenAI through LangGraph to decide which candidates are worth surfacing, then validate structured JSON with zod. |
| `persistFindings` | Upsert deduped `fleetgraph_findings`, add role-resolution evidence, create pending action proposals, and broadcast updates. |
| `classifyOnDemandUseCase` | Route on-demand chat into the concrete weekly plan, retro, director risk, or generic contextual path. |
| `answerWeeklyPlanQuality` | Critique plan specificity, workload, ownership, and nearby issue signals. |
| `answerRetroEvidence` | Compare retro content against plan, issues, and standup evidence. |
| `answerDirectorRisk` | Summarize project/program risks across stale issues, unowned work, weekly signals, and role ownership. |
| `completeRun` | Store branch, token usage, trace URL, status, and errors. |

Inspectable branch names include:

- `proactive_no_candidates`
- `proactive_stale_issue_findings_persisted`
- `proactive_unowned_issue_findings_persisted`
- `proactive_issue_risk_findings_persisted`
- `on_demand_contextual_chat_answered`
- `on_demand_weekly_plan_quality_answered`
- `on_demand_retro_evidence_answered`
- `on_demand_director_risk_answered`

## Use Cases

| # | Role | Trigger | Agent Detects / Produces | Human Decides |
| --- | --- | --- | --- | --- |
| 1 | Engineer | Issue has been `in_progress` longer than `FLEETGRAPH_STALE_ISSUE_HOURS` with no update | FleetGraph finding with issue, project, severity, rationale, role-resolution evidence, and next decision | Update, unblock, reassign, snooze, or resolve the finding |
| 2 | PM | Active `urgent`, `high`, or legacy `critical` issue has no assignee | FleetGraph finding plus a pending `assign_issue` proposal when a safe assignee can be resolved | Approve assignment, reject it, defer the issue, or accept the ownership gap |
| 3 | Engineer | Open a weekly plan and ask about quality, workload, specificity, or risk | Context-aware critique of plan quality using the plan, related docs, nearby issues, peer weekly docs, and standups | Revise the plan before submitting |
| 4 | PM | Open a weekly retro and ask about evidence or missed work | Gap summary between the retro, matching plan, issues, and evidence documents | Request changes or accept the retro |
| 5 | Director | Open a project/program and ask what needs attention | Risk summary across stale issues, unowned issues, recent weekly signals, and project/program ownership | Escalate, ask for an update, assign ownership, or wait |

## Role Resolution

`resolveFleetGraphRoles` normalizes identity references before FleetGraph chooses notification targets or action assignees. It reads:

- `workspace_memberships` and workspace admin/member role.
- Person documents with `properties.user_id`, `properties.reports_to`, title, and archive/delete state.
- Issue assignee and creator.
- Weekly plan/retro person and owner fields.
- Project/program `owner_id`, `accountable_id`, `consulted_ids`, and `informed_ids`.

Notification priority:

| Policy | Priority |
| --- | --- |
| Stale issue | issue assignee, project owner, project accountable, program owner, program accountable, issue creator, workspace admin |
| Unowned high-priority issue | project owner, project accountable, program owner, program accountable, issue creator, workspace admin |
| Weekly plan quality | week person, reports-to supervisor, project owner/accountable, program owner/accountable, workspace admin |
| Retro evidence check | week person, reports-to supervisor, project owner/accountable, program owner/accountable, workspace admin |
| Director risk summary | project/program accountable, project/program owner, workspace admin |

Each finding records the selected source and candidate list in `evidence.role_resolution`.

## Human-In-The-Loop

FleetGraph uses durable action proposals for state-changing recommendations. The first executable action is `assign_issue`.

Flow:

1. FleetGraph detects an unowned top-priority issue or the user asks for an assignment action in issue chat.
2. Server-side role resolution proposes a target assignee when it can do so from real Ship data.
3. A `fleetgraph_action_proposals` row is created with status `pending`, payload, target document, target user, and preconditions.
4. The chat card or action-item modal shows Approve and Reject controls.
5. Approval re-checks the issue still exists, the assignee is still a workspace member, the issue is still unassigned, and the proposal is still pending.
6. Only after approval does deterministic server code update `documents.properties.assignee_id`, write document history, mark the action `executed`, and resolve the linked finding.

An LLM response by itself never mutates data.

## Trigger Model

FleetGraph keeps polling for MVP. The API scheduler runs every 2 minutes by default:

- `FLEETGRAPH_SCHEDULER_ENABLED=true`
- `FLEETGRAPH_POLL_INTERVAL_MS=120000`
- `FLEETGRAPH_SCHEDULER_CONCURRENCY=3`

The scheduler uses a PostgreSQL advisory lock so only one API instance scans workspaces at a time. Workspaces run with bounded concurrency and log workspace count, per-workspace duration, total work duration, total pass duration, and skipped lock events.

Decision: polling, not webhooks, for MVP.

Tradeoffs:

- Reliability: polling works with the current Ship architecture and does not require a new event bus.
- Latency: the default interval leaves headroom under the PRD's 5-minute detection requirement for current MVP scale.
- Cost: SQL filters candidates first; the LLM is called only when candidate-positive work exists.
- Scaling: larger deployments should move to queue/event-assisted polling when scheduler pass duration approaches the poll interval.

## Observability

LangSmith tracing is controlled by environment:

- `LANGSMITH_TRACING=true`
- `LANGSMITH_API_KEY` or `LANGCHAIN_API_KEY`
- `LANGSMITH_PROJECT=ship-fleetgraph`

FleetGraph wraps graph invocation in a traceable root run tagged with `fleetgraph`, trigger type, workspace ID, run ID, use case, and trigger source. When LangSmith is configured, `fleetgraph_runs.trace_url` stores the run URL. If `FLEETGRAPH_SHARE_TRACES=true`, FleetGraph attempts to create a shared public trace URL; otherwise it stores the private LangSmith run URL. Trace-link failures are logged and do not fabricate a URL.

Recent runs and FleetGraph status APIs now expose `trace_url`.

## Test Cases

| # | Ship State | Expected Output | Trace / Verification |
| --- | --- | --- | --- |
| 1 | In-progress issue older than `FLEETGRAPH_STALE_ISSUE_HOURS` and assigned to a workspace member | Open stale-issue finding targeted to assignee/project/program fallback policy | `pnpm fleetgraph:stale-smoke`, branch `proactive_stale_issue_findings_persisted`, [shared trace](https://smith.langchain.com/public/c7ee27c9-82ad-4710-b642-6613e90202b3/r) |
| 2 | Active `urgent` or `high` issue with no assignee and resolvable project owner/accountable | Open unowned-issue finding plus pending `assign_issue` proposal | `pnpm fleetgraph:latency-smoke`, branch `proactive_unowned_issue_findings_persisted`, [shared trace](https://smith.langchain.com/public/8f94933d-6225-46d7-95bb-3c8003db1ad8/r) |
| 3 | Weekly plan document with related issues, peer weekly docs, and standup evidence | Structured answer on specificity, workload, risks, evidence gaps, and suggested human decisions | `pnpm fleetgraph:usecase-smoke`, branch `on_demand_weekly_plan_quality_answered`, [shared trace](https://smith.langchain.com/public/44e1e637-bf01-4c6a-b13e-7006e80cc459/r) |
| 4 | Weekly retro document with matching weekly plan, issues, and evidence documents | Structured answer comparing retro evidence against planned work and issue state | `pnpm fleetgraph:usecase-smoke`, branch `on_demand_retro_evidence_answered`, [shared trace](https://smith.langchain.com/public/f88b561e-d98c-4875-9763-72ff7525e759/r) |
| 5 | Project or program document with issue and weekly-document signals | Director-facing risk summary with ownership and escalation recommendations | `pnpm fleetgraph:usecase-smoke`, project [shared trace](https://smith.langchain.com/public/e9bf5e2b-7e8d-4e04-9a18-94bd20deadae/r), program [shared trace](https://smith.langchain.com/public/a4541ae2-06db-461b-a9f2-3b516d12973f/r) |
| 6 | User approves a pending `assign_issue` proposal | Issue assignee is updated, document history is recorded, proposal becomes `executed`, finding resolves | `fleetgraph-actions` tests |
| 7 | User rejects a pending `assign_issue` proposal | Proposal becomes `rejected`; issue remains unchanged | `fleetgraph-actions` tests |
| 8 | Scheduler scans polling-enabled workspaces | Workspaces run under bounded concurrency with advisory-lock protection and timing logs | `fleetgraph-scheduler` test |

Latest shared LangSmith trace URLs, captured on 2026-05-28 with `FLEETGRAPH_SHARE_TRACES=true`:

| Use Case | Trace URL |
| --- | --- |
| Stale issue | https://smith.langchain.com/public/c7ee27c9-82ad-4710-b642-6613e90202b3/r |
| Unowned high-priority issue | https://smith.langchain.com/public/8f94933d-6225-46d7-95bb-3c8003db1ad8/r |
| Weekly plan quality | https://smith.langchain.com/public/44e1e637-bf01-4c6a-b13e-7006e80cc459/r |
| Retro evidence check | https://smith.langchain.com/public/f88b561e-d98c-4875-9763-72ff7525e759/r |
| Director project risk | https://smith.langchain.com/public/e9bf5e2b-7e8d-4e04-9a18-94bd20deadae/r |
| Director program risk | https://smith.langchain.com/public/a4541ae2-06db-461b-a9f2-3b516d12973f/r |
| Contextual issue chat | https://smith.langchain.com/public/3aff604c-4985-42ba-8acf-2e50653d83c5/r |

Current automated and smoke verification:

```bash
pnpm --filter @ship/api test -- fleetgraph-routing fleetgraph-roles fleetgraph-actions fleetgraph-scheduler
pnpm --filter @ship/web test -- FleetGraphChat ActionItemsModal
pnpm --filter @ship/api type-check
pnpm --filter @ship/web type-check
pnpm --filter @ship/api fleetgraph:latency-smoke
pnpm --filter @ship/api fleetgraph:stale-smoke
pnpm --filter @ship/api fleetgraph:usecase-smoke
```

Set `FLEETGRAPH_SHARE_TRACES=true` to make the smoke scripts create public shared LangSmith links. Leave it unset in environments where traces must remain private.

## Latency Evidence

`api/src/scripts/fleetgraph-latency-smoke.ts` creates a real unassigned urgent issue in a polling-enabled workspace, repeatedly runs the scheduler, and fails if the open FleetGraph finding is not surfaced within 5 minutes. `api/src/scripts/fleetgraph-stale-smoke.ts` does the same for an assigned stale in-progress issue.

Run locally or against a deployment-equivalent database:

```bash
cd api
pnpm fleetgraph:latency-smoke
pnpm fleetgraph:stale-smoke
```

Optional override:

```bash
FLEETGRAPH_LATENCY_WORKSPACE_ID=<workspace-id> pnpm fleetgraph:latency-smoke
FLEETGRAPH_STALE_SMOKE_WORKSPACE_ID=<workspace-id> pnpm fleetgraph:stale-smoke
```

The scripts output workspace ID, issue ID, finding ID, run ID, branch, trace URL, attempts, event time, detection time, elapsed milliseconds, and the 5-minute target.

Latest local timing evidence on 2026-05-28:

| Detector | Branch | Trace | Elapsed | Target |
| --- | --- | --- | ---: | ---: |
| Unowned urgent issue | `proactive_unowned_issue_findings_persisted` | [shared trace](https://smith.langchain.com/public/8f94933d-6225-46d7-95bb-3c8003db1ad8/r) | 2,499 ms | 300,000 ms |
| Stale assigned issue | `proactive_stale_issue_findings_persisted` | [shared trace](https://smith.langchain.com/public/c7ee27c9-82ad-4710-b642-6613e90202b3/r) | 3,378 ms | 300,000 ms |

## Detection Latency

Production OVH latency evidence was captured on 2026-05-28 with `scripts/fleetgraph-ovh-stale-latency-evidence.mjs`. The script created a real assigned medium-priority in-progress issue through the deployed API, aged only that fixture on the OVH database, waited for the deployed scheduler tick, polled the deployed action-items API, and captured the `ActionItemsModal` after the FleetGraph item appeared. It did not call `runSchedulerOnce()` or any manual scheduler endpoint.

| Evidence | Value |
| --- | --- |
| Deployment | `https://ship.demos.kevinferretti.com` |
| Deployed commit | `cd053707a3b629ffef32619ab77c18ffa10704ca` |
| Workspace | Kevin's Workspace (`ac571ad1-1391-4b30-80fb-95c6209b62fe`) |
| Fixture issue | `#10` / `723d9723-5fd0-4ffa-b758-79f6de7df114` |
| Event introduced | `2026-05-28 21:14:54.933162+00` |
| Scheduler finding detected | `2026-05-28 21:16:13.722887+00` |
| Action-items API first observed | `2026-05-28T21:16:16.170Z` |
| `ActionItemsModal` observed | `2026-05-28T21:16:19.180Z` |
| Modal elapsed | 84,247 ms |
| Target | 300,000 ms |
| Branch | `proactive_stale_issue_findings_persisted` |
| JSON artifact | `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.json` |
| Modal screenshot | `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.jpg` |

The fixture issue and finding were marked done/resolved after artifact capture so the deployed workspace was not left with test action items.

## Deployment Evidence

FleetGraph-specific deployment proof is captured from the OVH deployment at `https://ship.demos.kevinferretti.com`.

Latest captured evidence, 2026-05-28:

| Evidence | Result |
| --- | --- |
| Public app URL | `https://ship.demos.kevinferretti.com` |
| Health URL | `https://ship.demos.kevinferretti.com/health` |
| Runtime commit verified by artifact | `42db21efc4484903186a9a8893b901c972804353` |
| Runtime health build time in artifact | `2026-05-28T20:20:02Z` |
| Main pipeline | GitLab pipeline `#9642`, passed |
| Authenticated evidence artifact | `api/artifacts/fleetgraph-deployment-evidence-2026-05-28-42db21e.json` |
| Deployed chat screenshot | `api/artifacts/fleetgraph-deployed-chat-42db21e.jpg` |
| Deployed HITL screenshot | `api/artifacts/fleetgraph-deployed-hitl-42db21e.jpg` |

The authenticated artifact verifies the deployed runtime state at the time it was captured:

- public app and health checks returned HTTP 200;
- `/health` commit matched `42db21efc4484903186a9a8893b901c972804353`;
- `/api/fleetgraph/status` was reachable with a Ship API token;
- OpenAI and LangSmith were configured;
- FleetGraph scheduler was enabled with effective polling active;
- scheduler concurrency was `3`;
- an authenticated manual FleetGraph run succeeded with run ID `a5fae7ed-0405-456e-9c45-e82aca25f1ce`;
- the manual run and recent status response included trace URLs;
- the artifact contains no Ship API token or bearer credential.

The deployed chat screenshot shows contextual FleetGraph chat on an issue document and a pending assignment proposal with Approve/Reject controls. The deployed HITL screenshot shows the Action Items modal with the FleetGraph finding, recommendation, target issue, and Approve assignment / Reject / Snooze / Resolve controls. The screenshot capture did not approve or reject the pending action.

The docs/evidence commit that added these artifacts is separate from the runtime commit verified inside the artifact. If a later docs-only deployment changes `/health` to a newer SHA, rerun the evidence command only when runtime behavior or deployment configuration changes.

To refresh this evidence after a new deployment:

1. Deploy the target commit and confirm `/health` reports the same SHA.
2. Ensure workspace-level FleetGraph polling is enabled in Settings -> FleetGraph.
3. Run:

```bash
export SHIP_API_TOKEN="<Ship API token for the deployed workspace>"
pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url https://ship.demos.kevinferretti.com --expected-commit "$(git rev-parse HEAD)" --run-fleetgraph
```

The command writes a JSON artifact under `api/artifacts/` when run through `pnpm --filter @ship/api`, verifies public access, triggers a real authenticated FleetGraph run, authenticates to `/api/fleetgraph/status`, checks OpenAI/LangSmith/scheduler configuration, and requires a FleetGraph trace URL. It does not write the API token.

## Architecture Decisions

Framework decision: TypeScript LangGraph inside `api/`.

- Chosen because it keeps graph execution close to PostgreSQL access, auth context, WebSocket notifications, document history, and deployment.
- Rejected alternative: a separate Python LangGraph worker. That would align with many LangGraph examples, but it would add a second runtime, duplicate Ship API/auth clients, and require extra deployment and tracing plumbing for the MVP.

LLM decision: OpenAI through `@langchain/openai`, default model `gpt-5.4-mini`, configurable with `FLEETGRAPH_OPENAI_MODEL`.

- Chosen because the deployed FleetGraph runtime uses OpenAI chat completions through LangChain and exposes the configured model in `/api/fleetgraph/status`.
- Rejected alternative: Anthropic/Bedrock for FleetGraph reasoning. Ship already has a separate Bedrock-backed AI analysis service, but FleetGraph's LangGraph implementation, smoke evidence, and deployed status path are wired to OpenAI, so switching providers would add integration risk without improving the MVP feedback loop.
- Model ID check: `api/src/services/fleetgraph.ts`, `api/src/routes/fleetgraph.ts`, `api/.env.example`, and the 2026-05-28 deployed evidence artifact all identify the FleetGraph default/deployed model as `gpt-5.4-mini`.

State management decision: split transient graph state from durable Ship state.

- Per-run state lives in LangGraph state.
- Durable run metadata lives in `fleetgraph_runs`.
- Durable notifications live in `fleetgraph_findings`.
- Durable approval gates live in `fleetgraph_action_proposals`.
- Deduplication uses `(workspace_id, dedupe_key)` for open findings and a partial unique index for pending action proposals.
- Resolved or dismissed findings suppress the same detector until the target issue has a newer `updated_at`, preventing immediate re-open loops.
- Rejected alternative: keep FleetGraph state only in memory or only in LangGraph checkpoints. That would lose scheduler continuity across API restarts and would not give Ship durable findings, approval gates, audit history, or UI-visible action items.
- Rejected alternative: write LLM-proposed mutations directly into documents. That would make HITL unenforceable, so FleetGraph persists proposals and executes only deterministic server-side actions after approval.

Deployment:

- The API scheduler runs in the OVH-hosted API container for MVP.
- Scheduler execution uses a PostgreSQL advisory lock for single-run safety if multiple API instances are active.
- A later production scaling step can move scheduler execution to a queue or dedicated worker container if workspace volume requires it.

## Cost Analysis

No-candidate proactive scheduler passes perform SQL only and have no OpenAI token cost. Candidate-positive proactive runs and on-demand chat use the configured OpenAI model.

Measured baselines should be recalculated from `fleetgraph_runs.token_usage` after each model or prompt change. Previous local development baselines for `gpt-5.4-mini` were approximately:

| Path | Input Tokens | Output Tokens | Approx Cost |
| --- | ---: | ---: | ---: |
| `proactive_no_candidates` | 0 | 0 | $0.0000 |
| `proactive_findings_persisted` stale issue | 355 | 168 | $0.0010 |
| `proactive_findings_persisted` unowned high-priority issue | 443 | 158 | $0.0010 |
| `on_demand_answered` | 1,238 | 173 | $0.0017 |

Projection assumptions:

- SQL candidate scan every 2 minutes at workspace level.
- LLM only on candidate-positive proactive runs.
- 2 on-demand invocations per user per day.
- 0.1 candidate-positive proactive model-backed runs per user per day.
