# Discovery Requirement Write-Up

## 1. OAuth Device Grant needs polling as a contract, not a loop

**Where found**

- `api/src/routes/oauth.ts:105-167`
- `api/src/routes/oauth.ts:720-820`
- `api/src/routes/oauth.ts:1186-1225`
- `sdk/src/ShipClient.ts:127-190`

**What it does and why it matters**

Plugforge implements Device Authorization Grant as a first-class OAuth flow for
the CLI. The server issues a hashed `device_code`, a separate hashed
human-entered `user_code`, a verification URL, an expiry, and a poll interval.
The token exchange path locks the device row while it evaluates state, returns
`authorization_pending` until a user approves, returns `slow_down` when the
client polls too quickly, consumes the device code once a token pair is issued,
and rejects invalid, expired, denied, or already consumed codes. Verification
attempt tracking separately locks repeated bad `user_code` submissions.

The SDK mirrors those semantics instead of hiding them behind a naive retry
loop. `ShipClient.deviceLogin()` calls `/oauth/device/code`, exposes the
verification prompt, sleeps for the server-provided interval, honors
`authorization_pending`, increases cadence on `slow_down`, and only constructs a
client after receiving a real token set.

This matters because CLI OAuth is mostly a state-machine problem. A simple
"poll until success" implementation can accidentally train clients to hammer the
server, reuse consumed codes, or treat a user-denied flow like a transient
network failure. The discovery is that the server and SDK both need to encode
the RFC's back-pressure and terminal states so a CLI can be pleasant without
being privileged.

**How I would apply this in a future project**

For future CLI OAuth work, I would design Device Grant around explicit states:
issued, pending, approved, denied, expired, consumed, and locked. I would store
only hashes for device and user codes, enforce polling intervals on the server,
return machine-readable polling errors, and make the SDK consume those errors as
part of its public contract. The CLI should print a prompt; the SDK should own
polling discipline.

## 2. HMAC webhooks are more than a signature header

**Where found**

- `api/src/services/webhooks.ts:528-575`
- `api/src/services/webhooks.ts:684-715`
- `api/src/services/webhooks.ts:1233-1239`
- `sdk/src/webhooks.ts:18-65`

**What it does and why it matters**

Plugforge signs webhook deliveries with a Stripe-style
`Ship-Signature: t=<unix-seconds>,v1=<hex-hmac>` header. The server signs the
exact JSON body with `HMAC-SHA256` over `timestamp.rawBody`, sends event and
subscription headers, and preserves a stable `Ship-Idempotency-Key`. Replay uses
the original delivery record rather than inventing a new event identity, so a
subscriber can dedupe replayed deliveries the same way it dedupes retries.

The SDK verifier checks the signature header shape, rejects stale timestamps
with a five-minute default tolerance, recomputes the HMAC over the exact raw
body bytes, and compares hex digests with `timingSafeEqual`. That raw-body
requirement is important: parsing and reserializing JSON can change whitespace,
key order, or encodings and make a legitimate delivery fail verification.

This matters because "signed webhooks" can be misleadingly small on paper. The
useful contract includes replay resistance, raw payload fidelity, idempotency,
retry/replay behavior, and subscriber ergonomics. The server-side signature and
the SDK-side verifier have to evolve together or the demo moment fails in the
terminal even when the database says the event was delivered.

**How I would apply this in a future project**

I would specify the full webhook verification envelope before writing delivery
code: canonical signed input, timestamp tolerance, idempotency key, retry and
replay semantics, and the exact SDK helper signature. I would keep the raw body
available at the HTTP boundary, make replay preserve event identity, and test
valid, tampered, stale, malformed, retry, and replay cases against the public
helper consumers will actually call.

## 3. Async iterator pagination turns cursors into a resource boundary

**Where found**

- `api/src/platform/pagination/cursor.ts:1-27`
- `api/src/routes/v1/index.ts:263-266`
- `api/src/routes/v1/index.ts:293-323`
- `api/src/routes/v1/index.ts:1101-1132`
- `sdk/src/pagination.ts:1-26`
- `sdk/src/documents/DocumentsClient.ts:13-29`
- `sdk/src/webhooks/WebhooksClient.ts:18-33`
- `sdk/src/webhooks/WebhooksClient.ts:64-90`

**What it does and why it matters**

The public API represents list results as `{ data, next_cursor }` and treats the
cursor as opaque. Server cursors encode a stable timestamp and id pair, then
validate the decoded shape before using it in list queries. Public route
metadata marks list routes as paginated and their Zod response schemas expose
`next_cursor` for documents, issues, sprints, webhook subscriptions, and webhook
deliveries.

The SDK keeps cursor handling out of consumer code with `paginateCursor()`.
Resource clients still expose `list()` for callers that want pages, but
`iterate()` methods yield individual documents, issues, sprints, subscriptions,
or deliveries until the server returns no next cursor. Consumers can write
`for await` loops without learning cursor encoding or remembering to copy
`next_cursor` into the next request.

This matters because pagination is part of the public platform contract, not a
database detail. If each resource client implements cursor walking separately,
small drift appears quickly: one client forgets `next_cursor`, another leaks
cursor internals, another drops filters on page two. Centralizing the iterator
keeps resource clients narrow and lets the API preserve stable ordering while
the SDK presents a simple collection-like experience.

**How I would apply this in a future project**

I would standardize list responses early, make cursors opaque and validated,
and expose both page-level and iterator-level SDK methods. I would also keep
filters in the iterator options so follow-up pages preserve the same query
contract. The server owns stable ordering and cursor validation; the SDK owns
developer ergonomics.
