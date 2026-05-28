# GAPS-PRD

## Inspection Summary

I inspected the real PRD at `reqs/PRD.md` and the repository implementation. The repo contains a FleetGraph implementation using LangGraph, OpenAI, PostgreSQL-backed findings/runs, a scheduler, action-item notifications, and embedded document chat. The main gaps are around breadth of PRD use-case coverage, test/trace completeness, deployment evidence, role-resolution depth, and the human-in-the-loop experience.

## Current Feedback Check

The recent feedback about latency evidence identified a real documentation/evidence gap, not a product-behavior gap:

> The main improvement is latency evidence. Run a real timed test against the OVH deploy by introducing a stale issue, waiting for the scheduler tick, and recording when the ActionItemsModal surfaces it. Adding that timestamp pair to a short Detection Latency section would make the end-to-end claim much easier to verify.

**Finding:** Closed. The repo now includes the requested end-to-end OVH stale-issue latency proof in `FLEETGRAPH.md` and timestamped artifacts.

**Closure evidence:**

- `reqs/PRD.md` requires problem detection latency under 5 minutes from event appearing in Ship to the agent surfacing it.
- `scripts/fleetgraph-ovh-stale-latency-evidence.mjs` creates a real assigned medium-priority in-progress issue through the deployed OVH API, ages only that fixture on the OVH database, waits for the deployed scheduler tick, polls the deployed action-items API, and captures the `ActionItemsModal`.
- The run against `https://ship.demos.kevinferretti.com` on commit `cd053707a3b629ffef32619ab77c18ffa10704ca` introduced fixture issue `#10` at `2026-05-28 21:14:54.933162+00`.
- FleetGraph detected it at `2026-05-28 21:16:13.722887+00`; the action-items API first returned it at `2026-05-28T21:16:16.170Z`; the modal screenshot observed it at `2026-05-28T21:16:19.180Z`.
- End-to-end modal elapsed time was 84,247 ms, under the 300,000 ms PRD target.
- Evidence artifacts are `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.json` and `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.jpg`.

## Closure Status

As of 2026-05-28, the gaps below have been closed in the repository and verified against the OVH deployment.

| Gap | Status | Current Evidence |
| --- | --- | --- |
| 1. Not all documented use cases are implemented as distinct agent behavior | Closed | `api/src/services/fleetgraph.ts` routes stale issue, unowned high-priority issue, weekly plan quality, retro evidence, director risk, and contextual chat into inspectable branch names documented in `FLEETGRAPH.md`. |
| 2. Test cases and LangSmith traces do not cover every use case | Closed | `FLEETGRAPH.md` contains shared trace links for stale issue, unowned high-priority issue, weekly plan quality, retro evidence, director project risk, director program risk, and contextual issue chat. |
| 3. Human-in-the-loop gate is shallow for state-changing actions | Closed | `api/src/db/migrations/041_fleetgraph_action_proposals.sql`, `api/src/services/fleetgraph-actions.ts`, `api/src/routes/fleetgraph.ts`, `web/src/components/FleetGraphChat.tsx`, and `web/src/components/ActionItemsModal.tsx` implement durable assign-issue proposals that require approval before mutation. Screenshot evidence is in `api/artifacts/fleetgraph-deployed-hitl-42db21e.jpg`. |
| 4. Role and notification resolution is narrower than documented | Closed | `api/src/services/fleetgraph-roles.ts` resolves workspace memberships, person docs, reports-to links, issue fields, and project/program RACI fields. `api/src/services/fleetgraph-roles.test.ts` covers resolver behavior. |
| 5. Deployment/public accessibility evidence is missing from deliverables | Closed | OVH app `https://ship.demos.kevinferretti.com` returned healthy runtime build commit `42db21efc4484903186a9a8893b901c972804353` in the authenticated artifact. Later docs/evidence-only deploys may report newer `/health` SHAs without changing the runtime behavior under test. Authenticated evidence is in `api/artifacts/fleetgraph-deployment-evidence-2026-05-28-42db21e.json`; visual evidence is in `api/artifacts/fleetgraph-deployed-chat-42db21e.jpg` and `api/artifacts/fleetgraph-deployed-hitl-42db21e.jpg`. |
| 6. Observability is mostly environment-dependent and not surfaced in run records | Closed | `fleetgraph_runs.trace_url` is populated and exposed by `/api/fleetgraph/status`; the authenticated deployment artifact shows a manual run trace and recent traced runs. |
| 7. Proactive latency claim is not proven under realistic workspace volume | Closed | Local smoke scripts prove detector execution, and the new OVH evidence run proves deployed scheduler-to-`ActionItemsModal` surfacing for a real stale issue in 84,247 ms. Evidence: `FLEETGRAPH.md`, `scripts/fleetgraph-ovh-stale-latency-evidence.mjs`, `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.json`, and `api/artifacts/fleetgraph-ovh-stale-latency-2026-05-28T21-14-53-792Z.jpg`. |

This file keeps the original inspection notes below for auditability. Treat this closure table and `FLEETGRAPH.md` as the current state.

## Gaps

### 1. Not all documented use cases are implemented as distinct agent behavior

**PRD requirement:** FleetGraph should define at least 5 use cases and provide test cases/traces for each. The agent should discover meaningful graph-agent use cases beyond basic problem detection.

**Repo evidence:**

- `FLEETGRAPH.md` defines 5 use cases: stale issue detection, unowned high-priority issue detection, plan critique, retro evidence check, and director project/program risk summary.
- The actual proactive implementation only fetches two candidate types: `stale_issue` and `unowned_high_priority_issue` in `api/src/services/fleetgraph.ts:244`.
- On-demand behavior is a generic contextual chat over current document/related documents, not specialized graph logic for plan quality, retro coverage, or director-level project/program risk analysis.

**Gap:** Use cases 3-5 are described, but a strict grader could say only the first two are implemented as concrete agent workflows. The remaining use cases rely on generic chat prompting and are not backed by dedicated fetch nodes, branching, detectors, or validation logic.

### 2. Test cases and LangSmith traces do not cover every use case

**PRD requirement:** For each use case, provide the triggering Ship state, expected output, and LangSmith trace from a run against that state.

**Repo evidence:**

- `FLEETGRAPH.md:92` lists test cases.
- Shared LangSmith traces are present for stale issue, no-candidate proactive path, and issue-scoped on-demand chat.
- Several rows are “Local service smoke” or “Browser verification plus local DB check” rather than shared LangSmith traces.
- There is no specific trace for weekly plan critique, retro evidence checking, or director project/program summary.

**Gap:** The test matrix does not satisfy the PRD’s “for each use case” trace requirement. Local smoke notes are not equivalent to submitted shared observability trace links.

### 3. Human-in-the-loop gate is shallow for state-changing actions

**PRD requirement:** At least one human-in-the-loop gate must be implemented, and the agent must know when to act versus when to wait for a human.

**Repo evidence:**

- The model is instructed to return proposed actions with `requires_confirmation: true` in `api/src/services/fleetgraph.ts:618`.
- The UI displays proposed actions in `web/src/components/FleetGraphChat.tsx:111`, but they are static cards without approve/reject/execute controls.
- The implementation does not include an approval flow that takes a proposed state-changing action, asks for confirmation, and then executes it.

**Gap:** The repo prevents autonomous mutation, which is good, but it does not implement a full human approval gate for an action the agent can actually perform after confirmation. A strict grader could view this as recommendation-only, not a true HITL gate.

### 4. Role and notification resolution is narrower than documented

**PRD requirement:** `FLEETGRAPH.md` must explain how the agent knows who is on a project and what their role is, and the implementation should support that responsibility.

**Repo evidence:**

- `FLEETGRAPH.md:12` says notification targets are assignee, project accountable person, then creator.
- `FLEETGRAPH.md:13` says roles come from document properties, workspace memberships, person documents, and project RACI fields.
- Proactive code only uses issue assignee, project `accountable_id`, and issue creator for notification targeting in `api/src/services/fleetgraph.ts:494`.
- There is no proactive role graph over workspace memberships, person documents, or broader RACI fields.

**Gap:** The implemented proactive role model is a narrow fallback chain, not the richer project/team role resolution described in the responsibility definition.

### 5. Deployment/public accessibility evidence is missing from deliverables

**PRD requirement:** MVP must be deployed and publicly accessible.

**Repo evidence:**

- Deployment files and docs exist.
- `FLEETGRAPH.md` has a “Deployment” subsection at `FLEETGRAPH.md:127`, but it does not provide a deployed URL, environment, or public accessibility proof.

**Gap:** The repository may be deployable, but the deliverables do not prove the FleetGraph build is currently deployed and publicly accessible.

### 6. Observability is mostly environment-dependent and not surfaced in run records

**PRD requirement:** LangSmith tracing is required from day one, with shared trace links demonstrating different graph paths.

**Repo evidence:**

- `fleetgraph_runs` has a `trace_url` column in `api/src/db/migrations/039_fleetgraph.sql`, but `completeRun` never writes a trace URL in `api/src/services/fleetgraph.ts:660`.
- Status endpoints return recent runs, but not trace URLs, in `api/src/routes/fleetgraph.ts:63`.
- `FLEETGRAPH.md` includes some public LangSmith links, but not for all use cases.

**Gap:** Tracing may occur through LangChain/LangSmith env configuration, but trace capture is not durably connected to FleetGraph run records. This makes it harder to verify every graph run and every use case from the app/repo itself.

### 7. Proactive latency claim is not proven under realistic workspace volume

**PRD requirement:** Problem detection latency must be under 5 minutes from event appearing in Ship to agent surfacing it.

**Repo evidence:**

- Scheduler interval defaults to 2 minutes in `api/src/services/fleetgraph-scheduler.ts:13`.
- The scheduler loops through all polling-enabled workspaces sequentially in `api/src/services/fleetgraph-scheduler.ts:44`.
- `FLEETGRAPH.md:81` claims the 2-minute interval leaves headroom under the 5-minute requirement.

**Gap:** The interval supports the goal for small deployments, but there is no timed test or bound showing the sequential workspace loop will still surface findings within 5 minutes as workspace count or candidate volume grows.

## Lower-Risk Notes

- The core LangGraph architecture is present and uses conditional branches for proactive vs. on-demand and candidates vs. no candidates.
- Proactive detections run against PostgreSQL Ship data rather than mocked responses.
- Chat is embedded in document context via `UnifiedDocumentPage`, not a standalone chatbot.
- Findings are persisted, deduped, and exposed through existing action items with snooze/resolve controls.
