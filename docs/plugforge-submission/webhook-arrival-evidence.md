# Webhook Arrival Evidence Checklist

This artifact defines the terminal screenshot or retained artifact required by
the Plugforge PRD social post. It should be produced from a current TTFE CI run
or a live deployment smoke run for the submitted commit.

## Required Visible Fields

The screenshot or retained log excerpt must show:

- `ship webhooks tail` running in listener mode.
- A signed `document.created` delivery arriving.
- The CLI or SDK verifier marking the payload as verified.
- Delivery identity, subscription identity, and idempotency metadata when
  available.
- No OAuth secrets, bearer tokens, CI tokens, database credentials, or private
  callback URLs.

## Preferred Source

Run the TTFE drill against an isolated migrated database:

```bash
DATABASE_URL=postgresql://localhost:5432/ship_test \
SHIP_TTFE_EVIDENCE_PATH=artifacts/ttfe-drill.json \
pnpm drill ttfe
```

The retained evidence should include:

- `artifacts/ttfe-drill.log`
- `artifacts/ttfe-drill.json`
- A terminal screenshot cropped to the `ship webhooks tail` output

## Review Criteria

- The artifact is from the current submitted commit.
- The webhook event is verified by the SDK helper, not just delivered.
- Replay evidence is shown in the demo video or adjacent retained artifact.
- The public link opens without requiring private repository credentials unless
  the grader explicitly accepts GitLab CI artifacts as the evidence location.
