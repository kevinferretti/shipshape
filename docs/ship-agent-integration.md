# Ship Agent Integration Guide

Ship can be used as the live issue tracker for agent-assisted work. Agents should interact with Ship through the API or the OpenAPI-generated MCP server, not by editing the database directly.

## Authentication

Create a Ship API token in Workspace Settings. Store it outside the repo.

Preferred shared agent env file:

```sh
mkdir -p ~/.ship
cat > ~/.ship/.env <<'EOF'
SHIP_API_TOKEN=ship_your_token_here
SHIP_URL=https://ship.example.com
EOF
```

The MCP server loads configuration with this precedence, highest first:

1. `SHIP_API_TOKEN` and `SHIP_URL` or `SHIP_API_URL` environment variables
2. `SHIP_ENV_FILE`, when set
3. `~/.codex/ship.env`
4. `~/.ship/.env`
5. `~/.claude/.env` for backwards compatibility

`SHIP_URL` may point at either the app root or `/api`; the MCP server normalizes it to the app root internally. `SHIP_URL` defaults to `http://localhost:3001` when omitted. `SHIP_API_TOKEN` is required.

## First-Party FleetGraph Agent

FleetGraph is Ship's built-in agent. In public-API mode it uses the same `/api/v1` routes and `@ship/sdk` request path as external clients:

* Reads: `ShipClient.agent.getFleetGraphContext()` and `ShipClient.agent.listFleetGraphProactiveCandidates()` call `GET /api/v1/agent/fleetgraph/context` and `GET /api/v1/agent/fleetgraph/proactive-candidates` when `FLEETGRAPH_PUBLIC_API_READS_ENABLED=true`.
* Actions: approved `assign_issue` proposals call `ShipClient.issues.assign()` and `POST /api/v1/issues/:id/assign` when `FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED=true`.
* Audit: public audit rows identify the stable FleetGraph OAuth app client id, attributed user id, route, required scope, status, and latency.

The remaining internal exception is token issuance: FleetGraph mints short-lived first-party OAuth access tokens server-side so scheduled runs can be attributed without an external OAuth redirect. This is an explicit first-party minting exception, not Authorization Code, Device Grant, or Client Credentials. Request handling after minting still goes through OAuth bearer middleware, scope checks, rate limiting, SDK calls, and public audit.

Security and invalidation behavior:

* Lifetime: minted FleetGraph access tokens expire after five minutes and do not receive refresh tokens.
* Auditability: public API audit rows keep the FleetGraph OAuth app client id, attributed user id, token id, route, required scope, status, latency, and request id.
* Revocation: bearer auth rejects tokens whose access-token row is revoked and tokens for a revoked FleetGraph OAuth app.
* Membership and owner deletion: bearer auth rejects tokens when the attributed user no longer has workspace membership. Workspace deletion removes the app and token rows through workspace foreign keys. Owner deletion removes the FleetGraph OAuth app row; existing minted tokens then fail bearer auth because they can no longer join to an active OAuth app. Public audit rows retain nullable historical references plus the stable client id.

`FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED` stays in place only while the legacy direct-service action fallback exists. GitLab CI runs `verify:fleetgraph_agent_flag_matrix` with the flag set to both `true` and `false`; remove the flag only after deleting the fallback path and updating the FleetGraph action tests so rollback compatibility is no longer expected.

## MCP Server

Ship's MCP server fetches `{SHIP_URL}/api/openapi.json` at startup and generates tools from the live API spec. This keeps Claude, Codex, and other MCP clients aligned with the deployed API.

Run manually:

```sh
cd /path/to/ship/api
SHIP_URL=https://ship.example.com SHIP_API_TOKEN=ship_your_token_here pnpm mcp
```

Claude config:

```json
{
  "mcpServers": {
    "ship": {
      "command": "npx",
      "args": ["tsx", "/path/to/ship/api/src/mcp/server.ts"]
    }
  }
}
```

Codex config:

```toml
[mcp_servers.ship]
command = "pnpm"
args = ["--dir", "/path/to/ship/api", "mcp"]
startup_timeout_sec = 60
```

Keep credentials in `~/.codex/ship.env`, `~/.ship/.env`, or environment variables rather than embedding tokens in client config.

## Agent Issue Workflow

Agents should treat Ship issues as the source of truth for planned and completed work:

1. Create or select an issue before implementation starts.
2. Add a document body with scope, done criteria, and expected evidence.
3. Set the issue to `in_progress` when work begins.
4. Update the body as evidence appears: commands, pipelines, screenshots, artifacts, links, and deployed commits.
5. Set the issue to `done` only after verification is complete.

For API/MCP updates, send `agent_metadata` when the change is made by an agent:

```json
{
  "state": "in_progress",
  "agent_metadata": {
    "updated_by": "codex",
    "session_context": "Started work on the selected issue"
  }
}
```

`updated_by` currently accepts `codex` and `claude`. Existing `claude_metadata` remains supported for backwards compatibility, but new integrations should use `agent_metadata`.

Useful MCP tools include:

* `ship_get_issues` to find existing work.
* `ship_post_issues` to create an issue shell.
* `ship_patch_documents_by_id` to maintain the issue body.
* `ship_patch_issues_by_id` to update state, priority, due date, and agent metadata.

Issue bodies should usually include these sections:

```md
## Scope

## Done When

## Evidence

## Notes / Blockers
```

When native Ship MCP tools are not available in the current client, use a temporary MCP stdio client that launches `pnpm --dir api mcp` and calls the same tools. Do not edit the database directly. Use direct HTTP only as a last resort, and disclose that fallback in the issue evidence.

## Failure Behavior

When Ship is unavailable, agents should keep working locally only if the user accepts degraded tracking. Queueing/retry behavior is client-specific; once Ship is reachable, replay issue state changes and evidence updates in order.
