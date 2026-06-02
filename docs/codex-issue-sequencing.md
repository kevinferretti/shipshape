# Codex Issue Sequencing

Codex issues can be worked as a single ordered queue by enabling the merge
labeler sequencer. When a Codex-created merge request lands on the default
branch, `scripts/codex-merge-labeler.sh` already moves the closing issue from
`codex:mr-created` to `codex:mr-merged`. With sequencing enabled, that same job
can promote the next blocked issue to `codex:ready`.

The merge labeler waits for default-branch verification jobs when they are
present, then deploy jobs wait for the merge labeler. That keeps the queue from
advancing from an unverified main commit while ensuring issue sequencing happens
before deploy or smoke jobs can consume the audit runner.

## Enable Sequencing

Set this project CI/CD variable:

```sh
CODEX_ISSUE_SEQUENCE_ENABLED=true
```

By default, promotion only changes labels. The existing GitLab webhook relay then
starts the worker pipeline for the new `codex:ready` issue, matching the manual
queueing flow.

If the relay is unavailable and you want the merge labeler to call the GitLab
pipeline API directly, also set:

```sh
CODEX_ISSUE_SEQUENCE_TRIGGER_PIPELINE=true
```

Keep that off when the relay is healthy; otherwise the ready-label webhook and
the direct API trigger can create duplicate no-op worker pipelines. The worker
resource group and issue-label checks make duplicates safe, but they still waste
CI time.

## Ordering

The sequencer is intentionally single-flight:

1. It stops if any open issue already has `codex:ready`, `codex:working`, or
   `codex:mr-created`.
2. It reads the sequence number from titles like `Plugforge 02/19: ...`.
3. It chooses the next open issue with `codex:blocked` and a higher sequence
   number than the issue that just merged.
4. It removes `codex:blocked`, adds `codex:ready`, and notes the promotion on
   the issue.

For multiple independent queues, set `CODEX_ISSUE_SEQUENCE_LABEL` to require an
extra label on candidate issues.

## Recovery

If a previous merge-labeler run moved a completed issue to `codex:mr-merged` but
stopped before promoting the next blocked issue, later default-branch runs can
recover. When there is no newly updated closing issue, the labeler looks for the
latest closed `codex:mr-merged` issue with a sequence number, uses that as the
floor, and promotes the next open `codex:blocked` issue.
