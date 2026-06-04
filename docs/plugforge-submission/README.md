# Plugforge Submission Evidence Intake

This packet holds the repo-owned intake material for PRD 40/42. It does not
close the final submission artifact gap by itself: the accepted evidence is a
real 3-5 minute demo video, a published social post, and a terminal
screenshot/artifact from the submitted commit showing `ship webhooks tail`
receiving a verified signed event.

The files here define how to capture those artifacts without committing secrets
or substituting stale evidence.

Do not mark issue #63 or PRD 40/42 resolved based only on this packet.

| Artifact                           | Path                                                           | Status                               | Review note                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo video runbook                 | [`demo-video-runbook.md`](./demo-video-runbook.md)             | Ready for recording                  | Covers the required 3-5 minute story: fresh terminal, SDK/CLI install, device login, document create, verified `ship webhooks tail`, and portal replay. |
| Social post copy                   | [`social-post.md`](./social-post.md)                           | Ready to post after evidence capture | Tags `@GauntletAI` and references the webhook-tail terminal screenshot.                                                                                 |
| Webhook arrival evidence checklist | [`webhook-arrival-evidence.md`](./webhook-arrival-evidence.md) | Awaiting current TTFE/live capture   | Defines the terminal artifact that proves verified signed webhook arrival without committing secrets.                                                   |

## Final Link Checklist

Before final submission, the submission operator must replace the
operator-owned placeholders below in the GitLab work item or final submission
form. Until these links exist, PRD 40/42 remains open. Do not commit OAuth
secrets, bearer tokens, CI tokens, database credentials, raw callback URLs
containing secrets, or private upload URLs.

| Required final link                          | Owner                  | Acceptance check                                                                                                    |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 3-5 minute demo video URL                    | Submission operator    | Opens without authentication required by the grader and follows [`demo-video-runbook.md`](./demo-video-runbook.md). |
| Published social post URL                    | Submission operator    | Opens publicly and contains `@GauntletAI`.                                                                          |
| Terminal screenshot or retained artifact URL | Submission operator    | Shows `ship webhooks tail` printing a verified signed `document.created` delivery.                                  |
| Current TTFE JSON/log artifact URL           | CI/deployment operator | Matches the submitted commit and records webhook receipt, SDK verification, and replay.                             |

## Submission Manifest Template

Use this shape when the operator has produced the real evidence:

```text
Demo video URL: [DEMO_VIDEO_URL]
Published social post URL: [SOCIAL_POST_URL]
Webhook terminal evidence URL: [WEBHOOK_EVIDENCE_URL]
Current TTFE artifact URL: [TTFE_ARTIFACT_URL]
Submitted commit: [COMMIT_SHA]
```
