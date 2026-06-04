# Plugforge Slack and GitHub Examples

Runnable reference flows for the PRD-listed Slack and GitHub integrations. They
use the public `@ship/sdk`, Ship OAuth bearer tokens, Ship signed webhooks, Slack
OAuth/Web API calls, and GitHub App webhook behavior. Secrets are read from
environment variables and are never printed.

## Build And Test

```bash
pnpm --filter @ship/plugforge-examples build
pnpm --filter @ship/plugforge-examples test
```

## Slack Flow

OAuth install URL:

```bash
SLACK_CLIENT_ID=123.abc \
SLACK_REDIRECT_URI=https://example.ngrok.dev/slack/callback \
SLACK_OAUTH_STATE="$(openssl rand -hex 16)" \
pnpm --filter @ship/plugforge-examples slack:install-url
```

Exchange the callback code for a Slack bot token:

```bash
SLACK_CLIENT_ID=123.abc \
SLACK_CLIENT_SECRET="$SLACK_CLIENT_SECRET" \
SLACK_REDIRECT_URI=https://example.ngrok.dev/slack/callback \
SLACK_OAUTH_CODE="$SLACK_OAUTH_CODE" \
pnpm --filter @ship/plugforge-examples slack:exchange-code
```

Bridge Ship signed webhooks to Slack:

```bash
SHIP_BASE_URL=http://localhost:3000 \
SHIP_TOKEN="$SHIP_TOKEN_WITH_webhooks_manage" \
SHIP_WEBHOOK_TARGET_URL=https://example.ngrok.dev/ship/slack/webhook \
SLACK_BOT_TOKEN="$SLACK_BOT_TOKEN" \
SLACK_CHANNEL_ID=C0123456789 \
pnpm --filter @ship/plugforge-examples slack:listen
```

Proof path:

1. The listener creates a real `/api/v1/webhooks` subscription through
   `ShipClient.webhooks.create()`.
2. A Ship `document.created` or `issue.assigned` event is delivered to the
   public target URL.
3. The listener verifies `Ship-Signature` with `verifyWebhook()`.
4. The listener posts a message through Slack `chat.postMessage`.

## GitHub Flow

Create a GitHub App webhook for pull request events and set its webhook secret.
Put a Ship marker in the PR title, body, or branch:

```text
SHIP-ISSUE:123e4567-e89b-12d3-a456-426614174000
```

Run the bridge:

```bash
SHIP_BASE_URL=http://localhost:3000 \
SHIP_TOKEN="$SHIP_TOKEN_WITH_issues_read_and_issues_write" \
GITHUB_WEBHOOK_SECRET="$GITHUB_WEBHOOK_SECRET" \
GITHUB_APP_ID="$GITHUB_APP_ID" \
GITHUB_APP_PRIVATE_KEY="$GITHUB_APP_PRIVATE_KEY" \
GITHUB_INSTALLATION_ID="$GITHUB_INSTALLATION_ID" \
pnpm --filter @ship/plugforge-examples github:listen
```

`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, and `GITHUB_INSTALLATION_ID` are
optional. When present, the example mints a GitHub App installation token and
comments on the PR after the Ship issue link is written.

The Ship OAuth token must include both `issues:read` and `issues:write`: the
bridge reads the issue content and `updated_at` value, then writes the PR link
only if that value is still current.

Proof path:

1. GitHub sends a real `pull_request` webhook signed with
   `X-Hub-Signature-256`.
2. The listener verifies the GitHub webhook HMAC before parsing the payload.
3. The listener extracts `SHIP-ISSUE:<id>` and calls
   `ShipClient.issues.get()` plus `ShipClient.issues.update()` with the
   issue's `updated_at` as an optimistic concurrency precondition.
4. When GitHub App credentials are configured, it calls the GitHub installation
   token endpoint and comments on the pull request through the GitHub REST API.

Keep OAuth client secrets, bot tokens, webhook secrets, private keys, and Ship
bearer tokens in a local secret manager or CI secret store. Do not commit them
to this repository or paste them into evidence docs.
