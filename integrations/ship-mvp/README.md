# Ship PRD Platform Demo

Standalone, short-lived demo app for the Plugforge PRD review. It runs on its
own domain and connects to Ship through OAuth, the public API, and SDK-backed
platform flows, so the walkthrough feels like a third-party app instead of an
embedded Ship page.

The browser flow intentionally uses the public, browser-safe SDK surface from
`@ship/sdk/browser`:
`ShipClient.authorizationCodeFlow()` generates the Authorization Code + PKCE
URL, `BrowserLocalStorageTokenStore` stores the returned token set, and the
document checks call `client.documents`. The full PRD live probes also exercise
device-code issuance, resource lists, webhook delivery logs, rate-limit headers,
and generated OpenAPI metadata. The demo never asks for, stores, or sends a
`client_secret`; configure the OAuth app as a public client.

Target public URL:

```text
https://ship-mvp.demos.kevinferretti.com/
```

Create a Ship OAuth app in `https://ship.demos.kevinferretti.com/developer`:

```text
Name: Ship PRD Demo
Client Type: Public
Redirect URI: https://ship-mvp.demos.kevinferretti.com/
Scopes: documents:read, documents:write, issues:read, sprints:read, webhooks:manage
```

Manual deploy from the repo root on the OVH host:

```sh
docker network create edge-proxy || true
docker compose -f integrations/ship-mvp/docker-compose.yml up -d --build
```

Add this site block to the shared edge-proxy Caddyfile:

```caddyfile
ship-mvp.demos.kevinferretti.com {
	encode zstd gzip

	handle_path /ship/* {
		reverse_proxy shipshape-api:80
	}

	handle {
		reverse_proxy ship-mvp:80
	}
}
```

The `/ship/*` proxy lets the browser call Ship's public API and token endpoint
from the MVP app's own origin without changing Ship's production CORS settings.
OAuth authorize/login still happens on `ship.demos.kevinferretti.com`; the
authorization code redirects back to this app.

Local development:

```sh
SHIP_PROXY_TARGET=http://localhost:3000 pnpm --dir integrations/ship-mvp mvp:dev
```
