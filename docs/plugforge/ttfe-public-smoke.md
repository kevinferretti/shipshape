# Plugforge TTFE Public Smoke

Use this public deployment smoke with a pre-registered writable Plugforge test
app, or provision one through the developer portal before running the commands.
The smoke proves that the deployed app can create a document, deliver a signed
webhook event, expose the delivery through the CLI tail path, and support replay
or SDK signature verification.

```bash
curl -fsS "$SHIP_URL/health"
curl -fsS "$SHIP_URL/api/v1/openapi.json" -o artifacts/plugforge-public-openapi.json
SHIP_BASE_URL="$SHIP_URL" ship login --client-id "$SHIP_CLIENT_ID" --scope "documents:read documents:write webhooks:manage"
TAIL_AFTER_ATTEMPTED_AT=$(node -e "console.log(new Date().toISOString())")
SHIP_BASE_URL="$SHIP_URL" ship webhooks tail --delivery-log --once --after-attempted-at "$TAIL_AFTER_ATTEMPTED_AT" --timeout-ms 30000 &
TAIL_PID=$!
SHIP_BASE_URL="$SHIP_URL" ship docs create --title "hello"
wait "$TAIL_PID"
```

The public smoke evidence should show terminal event arrival, a successful
portal or public replay of that delivery, and SDK verification of the
`Ship-Signature` header using the one-time webhook signing secret returned at
subscription creation.

Do not record OAuth secrets, bearer tokens, database URLs, or CI tokens in
deployment artifacts.
