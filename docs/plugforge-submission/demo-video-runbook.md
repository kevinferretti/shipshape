# Plugforge Demo Video Runbook

Target length: 3-5 minutes.

Audience: Plugforge reviewers validating that Ship behaves as a developer
platform, not just an internal app.

## Required Story

The PRD-required five-line story is:

```bash
pnpm add @ship/sdk @ship/cli
ship login
ship docs create --title "Plugforge webhook proof"
ship webhooks tail --once
# verified signed document.created delivery arrives
```

Then switch to the developer portal and replay one delivery.

## Recording Plan

| Time      | Shot                                                            | Proof to show                                                                                       |
| --------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| 0:00-0:20 | Open a clean terminal and introduce the target Ship deployment. | Browser or terminal shows the deployment URL and current commit from `/health` if available.        |
| 0:20-0:55 | Install the external SDK and CLI path.                          | Use published packages when available; otherwise use the repo tarball install flow from the README. |
| 0:55-1:35 | Run `ship login` with Device Authorization Grant.               | Show the device code flow succeeding, but avoid showing long-lived tokens or client secrets.        |
| 1:35-2:15 | Create or confirm a `document.created` webhook subscription.    | Show the target listener URL only if it is non-secret and temporary.                                |
| 2:15-3:05 | Run `ship webhooks tail --once` and create a document.          | Terminal prints a verified signed `document.created` event from the SDK verifier.                   |
| 3:05-4:15 | Open the developer portal delivery log and replay one delivery. | Show delivery status and replay result for the same event.                                          |
| 4:15-4:45 | Close on the TTFE artifact link and social post screenshot.     | Show the retained CI/live artifact path and the `@GauntletAI` post draft or published post.         |

## Evidence Rules

- Redact bearer tokens, OAuth client secrets, device verification codes after use,
  database URLs, CI tokens, and private callback URLs.
- Keep the final recording between 3 and 5 minutes.
- Use a current TTFE or live deployment run from the submitted commit. Do not
  splice in historical evidence from a different commit.
- Keep the terminal large enough that `ship webhooks tail`, `verified`, event
  type, delivery id, and replay result are readable.
