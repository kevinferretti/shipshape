# FleetGraph Presearch

## Phase 1: Define Your Agent

### 1. Agent Responsibility Scoping

- Monitor proactively: stale in-progress issues, missing standup signals, weak plans, missing retros, and project risk patterns.
- Surface conditions: issues with no recent update, active work lacking evidence, missing accountability artifacts, and project context where ownership is unclear.
- Allowed without approval: create FleetGraph findings, notify users, summarize context, and answer questions.
- Requires confirmation: issue state changes, reassignment, document edits, approvals, dismissals of project risk, and any generated update posted as a user.
- Project membership source: workspace memberships, person documents, issue assignees, week owners, and project RACI properties.
- Notification target: issue assignee first, then project accountable person, then workspace admin in future escalation logic.
- On-demand context: current document plus direct associations and children from `document_associations`.

### 2. Use Case Discovery

| Role | Pain Point | MVP Use Case |
| --- | --- | --- |
| Engineer | Work gets stuck quietly | Stale in-progress issue detection |
| Engineer | Standups are easy to miss | Missing execution signal summary |
| PM | Plans vary in quality | Plan risk and specificity critique |
| PM | Retros lack evidence | Retro coverage and evidence check |
| Director | Dashboards require interpretation | Project/program risk summary |

### 3. Trigger Model Decision

FleetGraph uses polling every 2 minutes for MVP. Polling is defensible because Ship does not currently have an event bus for every project state change, and SQL candidate scans are cheap compared with model calls. The graph exits before the model when no candidate exists.

Staleness tolerance: under 5 minutes for newly qualifying conditions. The stale issue threshold is separate and defaults to 48 hours.

Cost at scale:

- 100 projects: acceptable inside API process if grouped by workspace.
- 1,000 projects: add queueing and per-workspace batching.
- 10,000 projects: switch to hybrid events plus scheduled verification.

## Phase 2: Graph Architecture

### 4. Node Design

- Context nodes: `initializeRun`, `fetchContext`
- Fetch nodes: `fetchProactiveCandidates`
- Reasoning nodes: `reasonProactive`, `answerOnDemand`
- Action nodes: `persistFindings`
- Output nodes: `completeRun`

Parallel fetch candidates can be added later for standups, retros, and workload signals. MVP keeps one proactive detector end to end.

### 5. State Management

- Per-run: workspace, trigger, context document, candidates, findings, chat answer, token usage, branch.
- Persistent: runs and findings.
- Redundant API calls avoided by querying direct SQL joins and limiting context size.

### 6. Human-in-the-Loop Design

FleetGraph recommendations are gated. The graph returns proposed actions with `requires_confirmation=true` and does not mutate Ship work objects. Users can snooze or resolve FleetGraph findings.

### 7. Error and Failure Handling

- Missing OpenAI config fails the reasoning node and records a failed run.
- Missing workspace or context document fails loudly.
- Scheduler catches and logs failures without stopping the API.
- Findings are deduped, so repeated runs update existing open findings instead of spamming users.

## Phase 3: Stack and Deployment

### 8. Deployment Model

FleetGraph runs inside the Ship API process on AWS for MVP. The scheduler is controlled by `FLEETGRAPH_SCHEDULER_ENABLED` and `FLEETGRAPH_POLL_INTERVAL_MS`.

Authentication:

- Proactive mode uses server-side database access.
- On-demand mode uses the current authenticated Ship session.

### 9. Performance

- Poll interval: 2 minutes.
- Detection target: under 5 minutes from condition becoming visible in Ship.
- Token budget: SQL first, model only on positive candidates or explicit chat.
- Cost cliffs: broad project summaries and high-frequency on-demand usage.
