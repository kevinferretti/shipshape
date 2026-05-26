# FleetGraph

## Agent Responsibility

FleetGraph is a project intelligence agent embedded in Ship. It monitors real Ship workspace data and surfaces project risks before a user asks for them. The MVP responsibility boundary is intentionally narrow:

- Proactively monitor in-progress issues for stale execution signals.
- Reason on demand from the current Ship view: issue, project, week, program, plan, retro, or wiki document.
- Autonomously create FleetGraph findings and notify the relevant user in Ship.
- Never autonomously edit documents, change issue state, reassign work, mark work complete, or approve plans/retros.
- Require a human decision before any state-changing recommendation is executed.
- Notify the issue assignee first. If no assignee exists, use the project accountable person when available.
- Determine project/team roles from document properties, workspace memberships, person documents, and project RACI fields.
- Scope on-demand chat to the current document plus directly associated documents from `document_associations`.

The MVP proactive detection is stale in-progress issue detection: an issue in `in_progress` whose `updated_at` is older than the configured stale threshold, currently 48 hours by default. FleetGraph persists these as deduped `fleetgraph_findings`, which appear in the existing Ship action-item banner/modal.

## Graph Diagram

```mermaid
flowchart TD
  START(["START"]) --> Init["initializeRun"]
  Init --> Context["fetchContext"]
  Context --> Trigger{"triggerType?"}
  Trigger -->|"proactive"| Candidates["fetchProactiveCandidates"]
  Trigger -->|"on_demand"| Chat["answerOnDemand"]
  Candidates --> HasCandidates{"stale candidates?"}
  HasCandidates -->|"no"| Complete["completeRun"]
  HasCandidates -->|"yes"| Reason["reasonProactive"]
  Reason --> Persist["persistFindings"]
  Persist --> Notify["broadcast fleetgraph:updated"]
  Notify --> Complete
  Chat --> Gate["return proposed_actions with requires_confirmation=true"]
  Gate --> Complete
  Complete --> END(["END"])
```

Node types:

| Node | Type | Responsibility |
| --- | --- | --- |
| `initializeRun` | context | Create a durable `fleetgraph_runs` row. |
| `fetchContext` | fetch | Load workspace and current document context. |
| `fetchProactiveCandidates` | fetch | Query real Ship issues for stale in-progress work. |
| `reasonProactive` | reasoning | Use OpenAI through LangGraph to decide which candidates are worth surfacing. |
| `persistFindings` | action | Upsert deduped `fleetgraph_findings`. |
| `answerOnDemand` | reasoning/output | Answer contextual chat questions and return gated proposed actions. |
| `completeRun` | output | Store branch, token usage, and run result. |

Branching conditions:

- `triggerType = proactive` routes to proactive detection.
- `triggerType = on_demand` routes to contextual chat.
- `candidates.length = 0` exits without calling the model.
- `candidates.length > 0` calls the reasoning node and may persist findings.

## Use Cases

| # | Role | Trigger | Agent Detects / Produces | Human Decides |
| --- | --- | --- | --- | --- |
| 1 | Engineer | Issue has been `in_progress` longer than the stale threshold with no update | FleetGraph finding with issue, project, severity, rationale, and next-decision recommendation | Update, unblock, reassign, snooze, or resolve the finding |
| 2 | PM | Active work has assigned issues but no standup signal | Missing execution signal and impacted week/project context | Ask for a standup or accept the risk |
| 3 | Engineer | Open a weekly plan and ask FleetGraph about quality or risk | Context-aware critique of plan specificity, workload, and missing evidence | Revise the plan before submitting |
| 4 | PM | Retro is missing or lacks evidence against planned work | Gap summary between plan, retro, issues, and evidence | Request changes or accept the retro |
| 5 | Director | Open a project/program and ask what needs attention | Risk summary across stale issues, missing docs, and project role ownership | Escalate, ask for an update, or wait |

## Trigger Model

FleetGraph uses polling for the MVP. The API process runs a scheduler every 2 minutes by default (`FLEETGRAPH_POLL_INTERVAL_MS=120000`) and executes the same LangGraph graph used by on-demand chat.

Decision: polling, not webhooks, for MVP.

Tradeoffs:

- Reliability: polling works with the current Ship architecture and does not require a new event bus.
- Latency: a 2-minute interval leaves headroom under the PRD's 5-minute detection requirement.
- Cost: each run first uses SQL to find candidates. The LLM node only runs when candidates exist.
- Simplicity: the first deployed version has one operational moving part inside the existing API service.
- Future path: add webhooks or database notifications later for high-volume workspaces while keeping the same graph.

Estimated runs:

- 100 projects: about 720 workspace checks/day if grouped into 1 workspace; fewer model calls because no-candidate runs exit before reasoning.
- 1,000 projects: move to per-workspace sharding or event-assisted polling.
- 10,000 projects: hybrid event plus queue model required.

## Test Cases

| # | Ship State | Expected Output | Trace Link |
| --- | --- | --- | --- |
| 1 | Seeded issue `Create error handling` is `in_progress`, assigned to a user, and `updated_at` is older than `FLEETGRAPH_STALE_ISSUE_HOURS` | Open `fleetgraph_findings` row appears in that user's action items | [LangSmith trace](https://smith.langchain.com/public/0cd86da1-7203-4e95-bebf-cb697ea38bef/r) |
| 2 | No stale in-progress issues exist (`FLEETGRAPH_STALE_ISSUE_HOURS=9999` in local verification) | Graph exits through `proactive_no_candidates` without calling the model | [LangSmith trace](https://smith.langchain.com/public/f729141f-044a-45b1-9957-dac18e6bf027/r) |
| 3 | User opens issue `Create error handling` and asks "Who owns this issue and what is the next human decision?" | Contextual answer scoped to that issue and associated Ship context, resolving the assignee as Iris Nguyen | [LangSmith trace](https://smith.langchain.com/public/eb41848b-f944-481c-a12a-fd417908f988/r) |
| 4 | User asks FleetGraph for recommendations that could lead to changing Ship work | Chat returns proposed actions marked `requires_confirmation=true` and does not mutate Ship data | [LangSmith trace](https://smith.langchain.com/public/eb41848b-f944-481c-a12a-fd417908f988/r) |
| 5 | A FleetGraph finding is snoozed or resolved | Finding no longer appears in action items until snooze expires, or remains resolved | API/browser verification |

## Architecture Decisions

Framework: TypeScript LangGraph inside `api/`. This keeps the graph close to Ship's existing PostgreSQL access, auth context, WebSocket notifications, and deployment model.

LLM provider: OpenAI through `@langchain/openai`, default model `gpt-5.4-mini`, configurable via `FLEETGRAPH_OPENAI_MODEL`.

Observability: LangSmith tracing is enabled by environment (`LANGSMITH_TRACING=true`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`). LangGraph and LangChain model calls are tagged with `fleetgraph`, trigger type, workspace ID, and run ID.

State management:

- Per-run state lives in LangGraph state.
- Durable run metadata lives in `fleetgraph_runs`.
- Durable notifications live in `fleetgraph_findings`.
- Deduplication uses `(workspace_id, dedupe_key)` for open findings.

Human-in-the-loop:

- FleetGraph may notify and recommend.
- FleetGraph may not mutate Ship work objects without a future approval flow.
- On-demand action recommendations are returned as proposed actions with `requires_confirmation=true`.
- Findings can be snoozed or resolved by a human through protected API routes.

Deployment:

- The API scheduler runs in the AWS-hosted API process for MVP.
- A later production hardening step should move scheduler execution to a single leader, queue, or EventBridge task if multiple API instances are active.

## Cost Analysis

## Development and Testing Costs

| Item | Amount |
| --- | --- |
| Claude API - input tokens | Not used by FleetGraph MVP |
| Claude API - output tokens | Not used by FleetGraph MVP |
| OpenAI API - input tokens | 5,392 measured across model-backed development verification runs |
| OpenAI API - output tokens | 1,441 measured across model-backed development verification runs |
| Total invocations during development | 8 successful verification paths recorded in `fleetgraph_runs`, 6 of which used the model |
| Total development spend | About $0.0105 for measured model-backed runs at `gpt-5.4-mini` standard pricing |

Measured baselines:

| Path | Input Tokens | Output Tokens | Approx Cost |
| --- | ---: | ---: | ---: |
| `proactive_no_candidates` | 0 | 0 | $0.0000 |
| `proactive_findings_persisted` | 355 | 168 | $0.0010 |
| `on_demand_answered` | 1,238 | 173 | $0.0017 |

Pricing source: [OpenAI API pricing](https://openai.com/api/pricing/) for `gpt-5.4-mini` as checked on 2026-05-25: $0.75 per 1M input tokens and $4.50 per 1M output tokens.

## Production Cost Projections

| 100 Users | 1,000 Users | 10,000 Users |
| --- | --- | --- |
| About $10.55/month | About $105.50/month | About $1,055/month plus trigger scaling work |

Assumptions:

- Proactive runs per project per day: SQL candidate scan every 2 minutes at workspace level; LLM only on candidate-positive runs.
- On-demand invocations per user per day: 2.
- Average on-demand cost: measured final `on_demand_answered` baseline, about $0.0017/run.
- Candidate-positive proactive cost: measured `proactive_findings_persisted` baseline, about $0.0010/run.
- Candidate-positive proactive rate for projection: 0.1 model-backed proactive runs per user per day.
- No-candidate polling runs perform SQL only and have no OpenAI token cost.
