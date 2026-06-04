# Plugforge Social Post Artifact

Use this copy after the demo video and webhook-terminal evidence are captured.
Replace bracketed placeholders with public links that open for the reviewer.

```text
Ship is now a platform surface: OAuth Device Grant, a typed @ship/sdk, a CLI
reference integration, signed webhooks, and developer-portal replay.

The proof is the Time-to-First-Event path: install the SDK/CLI, run ship login,
create a document, and watch ship webhooks tail verify a signed document.created
event in the terminal.

Demo video: [DEMO_VIDEO_URL]
Webhook proof screenshot/artifact: [WEBHOOK_EVIDENCE_URL]

@GauntletAI
```

## Posting Checklist

- `@GauntletAI` is present in the published post.
- The attached screenshot or linked artifact shows `ship webhooks tail` receiving
  a verified signed event.
- Public links do not expose OAuth secrets, bearer tokens, CI tokens, database
  credentials, or private callback URLs.
- The demo video link points to the final 3-5 minute recording, not this draft.
