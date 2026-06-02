# Plugforge PRD GitLab Issue Workflow

Date: 2026-06-02

Sources:

- `reqs/PRD.md`
- `gaps/GAPS-PRD.md`
- `docs/codex-issue-sequencing.md`

This workflow turns the Plugforge PRD gaps into an ordered GitLab issue queue while protecting later issues from implementation drift. The queue should be stable enough for Codex sequencing, but every issue must still prove it is fresh before implementation starts.

## Queue Strategy

Use one ordered queue for PRD completion work.

- Title format: `Plugforge PRD 01/42: <outcome>`
- Use decimal digits for both sides of the sequence marker before creating issues. Do not use placeholders such as `NN`, because the Codex sequencer parses only numeric `number/total` title markers.
- Initial labels: `codex:blocked`, `plugforge-prd`, and one domain label such as `public-api`, `webhooks`, `sdk`, `portal`, `agent`, `ci`, or `submission`
- Promote only the first open issue to `codex:ready`
- Keep later issues blocked until sequencing promotes them
- Close or supersede stale downstream issues instead of implementing outdated scope

Each issue should describe the PRD outcome, not just a snapshot of the current implementation. That makes the issue resilient when earlier issues solve part of the same gap.

## Required Freshness Gate

Every implementation issue must start with a separate read-only freshness check. The freshness check should run in its own agent/thread with tightly scoped context. The implementation agent should receive only the freshness verdict and implementation brief, not the entire historical discussion.

Add this section to every PRD completion issue:

```md
## Freshness Gate

Before implementation, run a separate read-only freshness-check agent.

Inputs:
- This GitLab issue
- `reqs/PRD.md`
- `gaps/GAPS-PRD.md`
- Current branch/HEAD
- Relevant files and tests listed in this issue

Rules:
- Do not edit files.
- Do not implement.
- Prefer `rg`/targeted file reads over broad exploration.
- Decide whether this issue is still valid against the current codebase.
- If the issue is stale, recommend the smallest issue update: keep, narrow, split, reorder, close, or mark superseded.

Required output:
- Freshness verdict: `still valid`, `partially stale`, `already resolved`, or `blocked`
- Evidence: file/test references with concise notes
- Recommended issue update: keep scope as-is, narrow scope, split, close, supersede, or reorder
- Implementation brief: 3-6 bullets for the implementation agent

Do not implement until the freshness verdict has been reviewed.
```

## Freshness Agent Prompt

Use this prompt template when spawning the freshness-check agent:

```md
You are a read-only freshness-check agent for a Plugforge PRD completion issue.

Goal:
Determine whether the GitLab issue below is still accurate against the current repository and `reqs/PRD.md`.

Inputs:
- Issue: <paste issue title and body>
- PRD: `reqs/PRD.md`
- Gap analysis: `gaps/GAPS-PRD.md`
- Relevant files/tests: <paste list from issue>

Constraints:
- Do not edit files.
- Do not implement.
- Keep context small: use targeted `rg`, `sed`, and test/file reads.
- Treat the PRD as the source of truth unless the issue explicitly documents a defended PRD change.

Return exactly:
1. Freshness verdict: `still valid`, `partially stale`, `already resolved`, or `blocked`
2. Evidence:
   - <file/test reference>: <what proves the verdict>
3. Recommended issue update:
   - <keep/narrow/split/close/supersede/reorder and why>
4. Implementation brief:
   - <3-6 concise bullets for the implementation agent>
```

## Implementation Agent Handoff

The implementation agent should not reload the full PRD history by default. It should receive:

- The GitLab issue
- The freshness verdict
- The implementation brief
- The specific PRD excerpt or line references needed for the issue
- The relevant files/tests identified by the freshness agent

If the implementation agent discovers a material mismatch, it should stop and update the issue rather than broadening scope silently.

## Milestone Refresh Issue

Create one recurring queue-maintenance issue after each meaningful PRD completion batch. A good default is after each domain cluster, for example after contract correctness, event coverage, SDK/CLI, TTFE/CI, portal, agent, and submission artifacts.

Suggested title:

```text
Plugforge PRD Refresh: Revalidate remaining completion queue after <milestone>
```

Suggested body:

```md
## Purpose

Earlier PRD completion issues may have changed the shape of later work. Revalidate the remaining ordered GitLab issue queue before promoting the next milestone.

## Scope

- Review all open issues labeled `plugforge-prd`
- Compare each open issue with `reqs/PRD.md`, `gaps/GAPS-PRD.md`, and current `HEAD`
- Update stale issue bodies, dependencies, relevant files, and acceptance criteria
- Close issues that are already resolved
- Mark issues as superseded when another issue now owns the outcome
- Split issues that became too broad
- Reorder issues when dependencies changed

## Rules

- This is a planning/update issue, not an implementation issue
- Do not edit product code
- Keep changes limited to GitLab issue metadata/bodies and, if useful, `gaps/PRD-COMPLETION-TRACKER.md`
- Leave a comment summarizing every issue changed

## Acceptance Criteria

- Every open `plugforge-prd` issue has a current freshness status
- The next promotable issue is clear
- Any closed/superseded issues link to the issue or merge request that made them obsolete
- The queue still follows the ordering rules in `docs/codex-issue-sequencing.md`
```

## Optional Tracker

If the issue queue becomes hard to scan, add `gaps/PRD-COMPLETION-TRACKER.md` with one row per GitLab issue:

```md
| Seq | Issue | Domain | Status | Depends on | Freshness | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | <url> | public-api | open | none | still valid | Contract correctness |
```

Use the tracker as a summary, not a second source of truth. GitLab issues remain authoritative for implementation scope.

## Issue Body Template

```md
## PRD Outcome

<What full-PRD behavior this issue must make true.>

## Current Gap

<Brief summary from `gaps/GAPS-PRD.md`, updated if newer work changed it.>

## Relevant Files And Tests

- `<file or test>`
- `<file or test>`

## Freshness Gate

Before implementation, run a separate read-only freshness-check agent.

Inputs:
- This GitLab issue
- `reqs/PRD.md`
- `gaps/GAPS-PRD.md`
- Current branch/HEAD
- Relevant files and tests listed in this issue

Rules:
- Do not edit files.
- Do not implement.
- Prefer `rg`/targeted file reads over broad exploration.
- Decide whether this issue is still valid against the current codebase.
- If the issue is stale, recommend the smallest issue update: keep, narrow, split, reorder, close, or mark superseded.

Required output:
- Freshness verdict: `still valid`, `partially stale`, `already resolved`, or `blocked`
- Evidence: file/test references with concise notes
- Recommended issue update: keep scope as-is, narrow scope, split, close, supersede, or reorder
- Implementation brief: 3-6 bullets for the implementation agent

Do not implement until the freshness verdict has been reviewed.

## Acceptance Criteria

- <Behavioral criterion>
- <Contract/API/docs criterion>
- <Regression/proof criterion>

## Verification

- `<test or command>`
- `<test or command>`

## Dependencies

- Blocks: <future issue or none>
- Blocked by: <prior issue or none>
```
