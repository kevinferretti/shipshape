# Plugforge Final Submission Artifacts

This packet holds the repo-owned final submission artifacts for PRD 40/42. It is
intentionally split between material that can be committed safely and
operator-owned evidence that must be produced from the live deployment or TTFE
CI artifacts.

| Artifact                           | Path                                                           | Status                               | Review note                                                                                                                                             |
| ---------------------------------- | -------------------------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Demo video runbook                 | [`demo-video-runbook.md`](./demo-video-runbook.md)             | Ready for recording                  | Covers the required 3-5 minute story: fresh terminal, SDK/CLI install, device login, document create, verified `ship webhooks tail`, and portal replay. |
| Social post copy                   | [`social-post.md`](./social-post.md)                           | Ready to post after evidence capture | Tags `@GauntletAI` and references the webhook-tail terminal screenshot.                                                                                 |
| Webhook arrival evidence checklist | [`webhook-arrival-evidence.md`](./webhook-arrival-evidence.md) | Awaiting current TTFE/live capture   | Defines the terminal artifact that proves verified signed webhook arrival without committing secrets.                                                   |

## Final Link Checklist

Before final submission, replace the operator-owned placeholders below in the
GitLab work item or final submission form. Do not commit OAuth secrets, bearer
tokens, CI tokens, database credentials, raw callback URLs containing secrets, or
private upload URLs.

| Required final link                          | Owner                  | Acceptance check                                                                                                    |
| -------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| 3-5 minute demo video URL                    | Submission operator    | Opens without authentication required by the grader and follows [`demo-video-runbook.md`](./demo-video-runbook.md). |
| Published social post URL                    | Submission operator    | Opens publicly and contains `@GauntletAI`.                                                                          |
| Terminal screenshot or retained artifact URL | Submission operator    | Shows `ship webhooks tail` printing a verified signed `document.created` delivery.                                  |
| Current TTFE JSON/log artifact URL           | CI/deployment operator | Matches the submitted commit and records webhook receipt, SDK verification, and replay.                             |
