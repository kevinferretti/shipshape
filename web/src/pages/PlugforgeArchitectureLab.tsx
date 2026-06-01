import { useMemo, useState } from 'react';

type ArchitectureId = 'inprocess' | 'durable' | 'managed';
type DecisionArea = 'OAuth' | 'API Contract' | 'Webhooks' | 'SDK and CLI' | 'Portal' | 'Agent' | 'Operations';
type EventDiagramId = 'happy' | 'fanout' | 'retry' | 'replay' | 'outbox';
type UserFlowId = 'ttfe' | 'cli-daily' | 'browser-app' | 'slack' | 'github' | 'agent';

type Architecture = {
  id: ArchitectureId;
  name: string;
  posture: string;
  bestFor: string;
  caution: string;
  map: {
    clients: string[];
    edge: string[];
    core: string[];
    events: string[];
    evidence: string[];
  };
  moves: string[];
  tradeoffs: string[];
};

type Decision = {
  area: DecisionArea;
  title: string;
  recommendation: string;
  alternatives: string[];
  watch: string;
};

type EdgeCase = {
  area: DecisionArea;
  title: string;
  trigger: string;
  plan: string;
  proof: string;
};

type ChecklistItem = {
  id: string;
  group: string;
  label: string;
};

type TechChoice = {
  area: string;
  useNow: string[];
  addIfNeeded: string[];
  avoidForWeekOne: string[];
  rationale: string;
};

type UserFlow = {
  id: UserFlowId;
  label: string;
  actor: string;
  moment: string;
  feeling: string;
  transcript: string[];
  shipDoes: string[];
  externalAppDoes: string[];
  successSignal: string;
  risk: string;
};

const architectures: Architecture[] = [
  {
    id: 'inprocess',
    name: 'Contract-first in-process platform',
    posture: 'The best week-one path: one Express service, clean interfaces, hard public boundary.',
    bestFor: 'Passing the PRD with the smallest reliable surface while preserving clean upgrade points for Redis, workers, and managed auth later.',
    caution: 'The in-memory webhook deliverer must still behave like a real queue: deterministic retries, DLQ rows, replay, and idempotency keys.',
    map: {
      clients: ['CLI using Device Grant', '@ship/sdk resource clients', 'Browser OAuth app', 'Webhook listener'],
      edge: ['/oauth/* routes', '/api/v1 router', 'Bearer + scope middleware', 'ApiError + rate-limit headers'],
      core: ['Existing document services', 'Issue and sprint domain services', 'Postgres tables', 'Audit writer'],
      events: ['IEventBus in-process', 'Subscription matcher', 'HMAC signer', 'Deterministic retry scheduler'],
      evidence: ['OpenAPI fitness tests', 'TTFE drill', 'Developer portal', 'Agent OAuth app flag'],
    },
    moves: [
      'Add api/src/platform as the public contract layer instead of modifying internal route handlers.',
      'Generate OpenAPI from route metadata and Zod schemas before expanding endpoint count.',
      'Publish domain events from write services, not route handlers, so public and internal callers behave identically.',
      'Make the CLI consume only @ship/sdk from day one.',
    ],
    tradeoffs: [
      'Fastest to ship and easiest to test in one repo.',
      'Process crashes can interrupt queued webhook work unless you persist delivery state before attempting.',
      'Rate limits and retry queues reset on restart unless their state is backed by Postgres.',
    ],
  },
  {
    id: 'durable',
    name: 'Outbox plus worker architecture',
    posture: 'A production-leaning version: public API writes an event outbox, a worker owns delivery.',
    bestFor: 'Protecting webhook reliability and auditability once event volume, replay needs, or subscriber failures grow.',
    caution: 'It costs more implementation time because tests need worker orchestration, clock control, and outbox cleanup semantics.',
    map: {
      clients: ['CLI and SDK', 'OAuth web apps', 'Agent app through SDK', 'Webhook consumers'],
      edge: ['/oauth/* routes', '/api/v1 router', 'Token bucket store', 'Generated OpenAPI'],
      core: ['Domain services', 'Transactional outbox', 'Public audit log', 'Postgres source of truth'],
      events: ['Outbox poller', 'Queue-backed deliverer', 'Retry worker', 'DLQ replay worker'],
      evidence: ['Worker smoke tests', 'Spec parity CI', 'Delivery latency SLO', 'Portal delivery filters'],
    },
    moves: [
      'Write domain mutation and event outbox row in the same database transaction.',
      'Have workers claim outbox rows with skip-locked queries or a queue library.',
      'Persist attempt_number, next_attempt_at, and idempotency_key before delivery.',
      'Expose replay as a new delivery attempt, not as mutation of historical evidence.',
    ],
    tradeoffs: [
      'Best reliability story and cleanest crash recovery.',
      'More moving parts during the one-week sprint.',
      'Requires careful idempotency and clock-injected tests to avoid flaky webhook timing.',
    ],
  },
  {
    id: 'managed',
    name: 'Managed edge services architecture',
    posture: 'An enterprise path: externalize OAuth, rate limits, queueing, and docs hosting.',
    bestFor: 'A real production launch where security review, compliance posture, and operational scale matter more than learning by hand.',
    caution: 'The PRD asks for hand-rolled minimal IETF-correct flows for learning, so this should be documented as future architecture.',
    map: {
      clients: ['Published SDK', 'CLI installer', 'Partner apps', 'Integration marketplace'],
      edge: ['Auth0 or Ory Hydra', 'Edge rate limiting', 'API gateway', 'Hosted Swagger or Redoc'],
      core: ['Ship domain services', 'Internal API remains private', 'Audit warehouse', 'Tenant isolation'],
      events: ['SQS or Inngest', 'Webhook workers', 'Secrets manager', 'Replay console'],
      evidence: ['Runbooks', 'Synthetic TTFE', 'Partner sandbox', 'Security dashboards'],
    },
    moves: [
      'Keep the same route metadata, scopes, SDK, and webhook signature contract.',
      'Swap token validation and rate-limit adapters behind interfaces.',
      'Move delivery queue state out of the API process.',
      'Publish sandbox credentials and stable docs URLs for external developers.',
    ],
    tradeoffs: [
      'Strongest operations story after graduation.',
      'Least aligned with the PRD learning objective if used immediately.',
      'Vendor behavior can complicate exact ApiError and OAuth edge-case control.',
    ],
  },
];

const decisionAreas: Array<DecisionArea | 'All'> = [
  'All',
  'OAuth',
  'API Contract',
  'Webhooks',
  'SDK and CLI',
  'Portal',
  'Agent',
  'Operations',
];

const decisions: Decision[] = [
  {
    area: 'OAuth',
    title: 'OAuth app registration',
    recommendation: 'Create oauth_apps with client_id, hashed client_secret, redirect_uris, owner, requested_scopes, revoked_at, and created_at.',
    alternatives: ['Reuse existing API tokens', 'Use a managed OAuth provider immediately', 'Store recoverable secrets'],
    watch: 'Raw client_secret must be shown exactly once on create and rotation. Browser back, logs, screenshots, and audit rows must not leak it.',
  },
  {
    area: 'OAuth',
    title: 'Authorization Code + PKCE',
    recommendation: 'Persist code_challenge and code_challenge_method at authorize time; require code_verifier at token exchange.',
    alternatives: ['Client secret only', 'Implicit flow', 'Long-lived personal token'],
    watch: 'Wrong verifier must return 400 invalid_grant. Auth code reuse, expired code, redirect_uri mismatch, and scope upgrade all need explicit behavior.',
  },
  {
    area: 'OAuth',
    title: 'Device Authorization Grant for CLI',
    recommendation: 'Use RFC 8628 device_code, user_code, verification URL, polling interval, authorization_pending, and slow_down.',
    alternatives: ['Copy-paste PAT', 'Localhost callback', 'Browser-only auth code flow'],
    watch: 'Concurrent CLI sessions can hammer /oauth/token. Slow-down must change client behavior and be covered by a drill.',
  },
  {
    area: 'OAuth',
    title: 'Refresh token rotation',
    recommendation: 'Issue one-time-use refresh tokens in families; reuse invalidates the family and forces re-authentication.',
    alternatives: ['No refresh tokens for MVP', 'Long-lived access tokens', 'Reusable refresh tokens'],
    watch: 'Two simultaneous refreshes can look like theft. Use family versioning or a grace strategy with clear audit evidence.',
  },
  {
    area: 'API Contract',
    title: 'Public/internal boundary',
    recommendation: 'Create api/src/platform/api/v1 as a fresh router that calls domain services, not api/src/routes handlers.',
    alternatives: ['Mount existing internal routes under /api/v1', 'Proxy to internal HTTP endpoints', 'Duplicate SQL in public handlers'],
    watch: 'A lint rule should fail when /api/v1 imports from internal handler files. This is cheaper than fixing contract leaks later.',
  },
  {
    area: 'API Contract',
    title: 'ApiError everywhere',
    recommendation: 'Throw ApiError from public middleware and handlers; one public error middleware returns { code, message, details?, request_id }.',
    alternatives: ['Return existing { success, error } shapes', 'Let Express default errors through', 'Route-by-route response bodies'],
    watch: 'The current app has multiple internal error shapes. Public failures need a fitness test that enumerates every /api/v1 route.',
  },
  {
    area: 'API Contract',
    title: 'Cursor pagination',
    recommendation: 'Use opaque base64 JSON cursors over stable sort fields such as { timestamp, id }; return { data, next_cursor }.',
    alternatives: ['Offset pagination', 'Expose raw SQL cursors', 'No pagination for MVP lists'],
    watch: 'Reordering documents must not duplicate or skip records. Cursor decode errors should be validation_failed, not server_error.',
  },
  {
    area: 'API Contract',
    title: 'Generated OpenAPI',
    recommendation: 'Register route metadata beside Zod request and response schemas; generate /api/v1/openapi.json in-process as OpenAPI 3.1.',
    alternatives: ['Hand-write docs', 'Generate from TypeScript types only', 'Use the existing internal OpenAPI unchanged'],
    watch: 'The repo already has zod-to-openapi for the internal API, but it emits 3.0.0 today. Public spec needs 3.1 validation and parity tests.',
  },
  {
    area: 'Webhooks',
    title: 'Event source of truth',
    recommendation: 'Publish events from domain write paths through IEventBus so UI writes, public API writes, and agent writes behave the same.',
    alternatives: ['Emit only from /api/v1 handlers', 'Database triggers only', 'Cron-based diff scanner'],
    watch: 'Route-layer events make the agent rewire less meaningful because internal UI actions and public actions diverge.',
  },
  {
    area: 'Webhooks',
    title: 'Delivery durability',
    recommendation: 'For MVP, persist delivery log and next attempts in Postgres even if the scheduler is in-process.',
    alternatives: ['Pure memory queue', 'Redis queue from day one', 'Synchronous subscriber calls inside request handling'],
    watch: 'Request latency should not include subscriber latency. Crash recovery should not lose evidence of an event that committed.',
  },
  {
    area: 'Webhooks',
    title: 'Signature contract',
    recommendation: 'Sign `${timestamp}.${rawBody}` with HMAC-SHA256 and send Ship-Signature: t=<unix>,v1=<hex>.',
    alternatives: ['Sign parsed JSON', 'Sign body only', 'JWT event payloads'],
    watch: 'Express JSON middleware destroys raw body fidelity for incoming verification tests. The SDK verifier must reject tamper, missing v1, and old timestamps.',
  },
  {
    area: 'Webhooks',
    title: 'Retry and replay',
    recommendation: 'Use deterministic clock injection for 1s, 4s, 16s, 1m, 5m, 30m retries; replay with original idempotency key.',
    alternatives: ['setTimeout sleeps in tests', 'Retry forever', 'Manual replay creates a new event id'],
    watch: '4xx permanent failure vs 429 transient needs an explicit call. Replays should create auditable new attempts while preserving subscriber dedupe keys.',
  },
  {
    area: 'SDK and CLI',
    title: 'SDK implementation style',
    recommendation: 'Hand-write resource clients for quality, then parity-test methods against the generated OpenAPI spec.',
    alternatives: ['Fully generated SDK', 'Curl examples only', 'Use internal frontend API client'],
    watch: 'The SDK should expose typed error unions and async iterator pagination. Drift must fail CI, not become documentation debt.',
  },
  {
    area: 'SDK and CLI',
    title: 'CLI reference integration',
    recommendation: 'Build ship login, ship docs ls/get/create, and ship webhooks tail entirely on @ship/sdk.',
    alternatives: ['Portal-only demo', 'Direct API calls from CLI', 'Slack first'],
    watch: 'The CLI is the proof loop. If it imports api/src, the platform story collapses.',
  },
  {
    area: 'Portal',
    title: 'Developer portal dogfooding',
    recommendation: 'Let the portal use the public API for apps, subscriptions, delivery logs, and replay wherever practical.',
    alternatives: ['Internal admin-only endpoints', 'Static docs page', 'No portal until after final'],
    watch: 'A small portal is enough: apps, one-time secret display, webhooks, delivery log, replay. Payload reveal and secret rotation need leakage controls.',
  },
  {
    area: 'Agent',
    title: 'Agent-as-citizen flow',
    recommendation: 'Seed a first-party OAuth app, grant least scopes, use SDK behind a feature flag, and audit every agent public API call.',
    alternatives: ['Keep direct service calls', 'Use a super-admin token', 'Client Credentials without user context'],
    watch: 'CI should run agent tests with the flag on and off. The demo proof is audit rows showing app client_id, user_id, route, scope, and latency.',
  },
  {
    area: 'Operations',
    title: 'Rate limits and audit trail',
    recommendation: 'Token-bucket per app and per token; every public response carries rate-limit headers and every call writes a public audit row.',
    alternatives: ['Only express-rate-limit globally', 'No limits in MVP', 'Audit only failures'],
    watch: '429 responses still need ApiError plus Retry-After. Audit growth must be budgeted separately from webhook delivery logs.',
  },
  {
    area: 'Operations',
    title: 'Fitness tests as the architecture spine',
    recommendation: 'Enumerate /api/v1 routes and assert scope declaration, OpenAPI entry, ApiError failures, pagination shape, and SDK parity.',
    alternatives: ['Manual checklist', 'Endpoint unit tests only', 'Swagger smoke test only'],
    watch: 'These tests are your TODO list. Add them early enough that incomplete routes are visible instead of surprising you on Sunday.',
  },
];

const edgeCases: EdgeCase[] = [
  {
    area: 'OAuth',
    title: 'PKCE verifier mismatch',
    trigger: 'A malicious or buggy client exchanges a real authorization code with the wrong code_verifier.',
    plan: 'Return 400 invalid_grant, burn the code, record the failed exchange, and never issue tokens.',
    proof: 'Playwright negative case: /oauth/authorize -> consent -> /oauth/token with wrong verifier returns ApiError code invalid_grant.',
  },
  {
    area: 'OAuth',
    title: 'Refresh token reuse',
    trigger: 'A stolen refresh token is used after the legitimate client already rotated it.',
    plan: 'Mark the token family compromised, revoke descendants, force a fresh OAuth flow, and write an audit event.',
    proof: 'Reuse drill proves old token fails, newer family token fails, and access requires re-authentication.',
  },
  {
    area: 'API Contract',
    title: 'Public route imports an internal handler',
    trigger: 'A developer tries to mount api/src/routes/documents.ts inside /api/v1 to move faster.',
    plan: 'Use domain services from both public and internal routers; enforce no-restricted-imports for public and integrations paths.',
    proof: 'Lint test fails on a fixture import from api/src/routes/* inside api/src/platform/api/v1/*.',
  },
  {
    area: 'API Contract',
    title: 'Cursor after reorder',
    trigger: 'A document is repositioned or renamed while a client is paging through documents.',
    plan: 'Cursor uses immutable or monotonic sort fields plus id tiebreaker; list contract documents stable ordering semantics.',
    proof: 'Integration test pages, mutates order, continues from cursor, and asserts no duplicate or missing IDs.',
  },
  {
    area: 'API Contract',
    title: 'OpenAPI generator throws at boot',
    trigger: 'A malformed Zod schema or duplicate operationId breaks spec generation.',
    plan: 'Fail fast in non-production tests; in production expose health degraded rather than serving a stale public contract silently.',
    proof: 'Unit test validates generated 3.1 schema and spec-route parity before the server image is deployable.',
  },
  {
    area: 'Webhooks',
    title: 'Subscriber returns 500 three times',
    trigger: 'A webhook target has a transient outage and succeeds on the fourth attempt.',
    plan: 'Retry at 1s, 4s, and 16s or later with jitter; record every attempt and final success.',
    proof: 'Virtual-clock test advances time and asserts attempt timestamps, response statuses, and delivery log rows.',
  },
  {
    area: 'Webhooks',
    title: 'Subscriber returns 400',
    trigger: 'A webhook endpoint says the event payload is invalid.',
    plan: 'Treat most 4xx responses as permanent failure, write DLQ state immediately, and make it visible in the portal.',
    proof: 'Delivery test receives no scheduled retry and portal query returns the failed delivery with response excerpt.',
  },
  {
    area: 'Webhooks',
    title: 'Signing secret rotates mid-flight',
    trigger: 'An operator rotates a subscription secret while an older delivery is scheduled for retry.',
    plan: 'Version subscription secrets; sign each attempt with the active secret at attempt time or support a grace period explicitly.',
    proof: 'Rotation test documents which secret verifies original attempt, retry attempt, and replay attempt.',
  },
  {
    area: 'Webhooks',
    title: 'Raw body mismatch',
    trigger: 'The verifier computes HMAC over re-stringified JSON instead of the exact bytes sent.',
    plan: 'SDK verifier accepts rawBody only. Deliverer signs exactly the serialized payload bytes it posts.',
    proof: 'Whitespace-preserving tamper test: same JSON semantics with different bytes must fail verification.',
  },
  {
    area: 'SDK and CLI',
    title: 'Token store corruption',
    trigger: 'The CLI token file is truncated or has stale refresh credentials.',
    plan: 'Return typed auth error, clear corrupted token state only after user confirmation or a safe backup, then restart device flow.',
    proof: 'CLI test injects bad token file and asserts clear message plus successful re-login path.',
  },
  {
    area: 'Portal',
    title: 'One-time secret display leakage',
    trigger: 'User creates or rotates a client secret and then navigates back, screenshots, or errors.',
    plan: 'Keep raw secret only in memory for the success view; never log it, cache it, or return it from list/detail endpoints.',
    proof: 'Browser test verifies refresh/back loses raw secret and network log after creation never includes it again.',
  },
  {
    area: 'Agent',
    title: 'Agent bypasses the public API',
    trigger: 'A refactor leaves one agent action calling a domain service directly.',
    plan: 'Feature-flag SDK path, remove direct imports from agent modules, and assert audit rows for each agent action.',
    proof: 'Agent test runs an action and then queries public audit trail for the first-party OAuth app client_id.',
  },
];

const checklist: ChecklistItem[] = [
  { id: 'oauth-apps', group: 'MVP gate', label: 'OAuth app registration stores hashed client_secret and shows raw secret once.' },
  { id: 'auth-code', group: 'MVP gate', label: 'Authorization Code + PKCE passes positive and wrong-verifier Playwright tests.' },
  { id: 'bearer', group: 'MVP gate', label: 'Bearer middleware returns distinct 401 codes for missing, invalid, and expired tokens.' },
  { id: 'documents', group: 'MVP gate', label: 'Documents list, get, and create exist under /api/v1 with declared scopes.' },
  { id: 'api-error', group: 'MVP gate', label: 'Every public failure returns ApiError with request_id.' },
  { id: 'scopes', group: 'MVP gate', label: 'ScopeRegistry is data-driven and 403 names the missing scope.' },
  { id: 'openapi', group: 'MVP gate', label: 'Generated OpenAPI 3.1 is served and schema-validated in tests.' },
  { id: 'sdk-me', group: 'MVP gate', label: '@ship/sdk has ShipClient({ token }).me() against a running server.' },
  { id: 'webhooks', group: 'Complete platform', label: 'Event registry, bus, subscriptions, HMAC signing, retries, DLQ, and replay work end-to-end.' },
  { id: 'device', group: 'Complete platform', label: 'Device Authorization Grant powers ship login and honors slow_down.' },
  { id: 'refresh', group: 'Complete platform', label: 'Refresh token rotation and stolen-token family invalidation are proven.' },
  { id: 'rate-limit', group: 'Complete platform', label: 'Per-app and per-token rate limits emit headers on all public responses.' },
  { id: 'portal', group: 'Complete platform', label: 'Developer portal can register apps, rotate secrets, manage webhooks, inspect logs, and replay.' },
  { id: 'ttfe', group: 'Evidence', label: 'pnpm drill ttfe runs clean install -> login -> create doc -> verified webhook.' },
  { id: 'fitness', group: 'Evidence', label: 'Fitness tests assert route/spec/scope/error/pagination/SDK parity.' },
  { id: 'agent', group: 'Evidence', label: 'Agent uses OAuth app -> SDK -> public API, with audit-log proof.' },
  { id: 'docs', group: 'Evidence', label: 'docs/architecture.md explains SOLID, composition root, flows, failure modes, and agent before/after.' },
  { id: 'cost', group: 'Evidence', label: 'AI cost analysis separates platform traffic from user-initiated agent LLM calls.' },
];

const dataModel = [
  {
    name: 'oauth_apps',
    fields: 'id, client_id, client_secret_hash, redirect_uris, owner_user_id, requested_scopes, revoked_at',
    concern: 'Secret rotation, owner deletion, app deactivation, seeded grader app.',
  },
  {
    name: 'oauth_codes',
    fields: 'code_hash, app_id, user_id, redirect_uri, code_challenge, method, scopes, expires_at, used_at',
    concern: 'Single use, short TTL, redirect_uri exact match, PKCE mismatch burns code.',
  },
  {
    name: 'oauth_tokens',
    fields: 'access_token_hash, refresh_token_hash, family_id, app_id, user_id, scopes, expires_at, revoked_at',
    concern: 'Rotation races, family compromise, expired-token error code, token store recovery.',
  },
  {
    name: 'public_api_audit',
    fields: 'request_id, app_id, user_id, route, scope_used, status, latency_ms, created_at',
    concern: 'Agent-as-citizen proof, rate-limit diagnosis, retention and privacy.',
  },
  {
    name: 'webhook_subscriptions',
    fields: 'app_id, event_type, target_url, signing_secret_hash, secret_version, active',
    concern: 'Secret shown once, rotation grace, URL validation, per-event fanout.',
  },
  {
    name: 'webhook_events',
    fields: 'id, type, payload, schema_version, idempotency_key, occurred_at',
    concern: 'Payload minimization, schema evolution, replay identity.',
  },
  {
    name: 'webhook_deliveries',
    fields: 'subscription_id, event_id, attempt_number, status, response_excerpt, latency_ms, next_attempt_at',
    concern: 'DLQ visibility, deterministic retry tests, replay evidence, log growth.',
  },
];

const technologyChoices: TechChoice[] = [
  {
    area: 'Public API contract',
    useNow: [
      'Express Router for /api/v1',
      'Zod for request/response schemas',
      '@asteasolutions/zod-to-openapi already in api/package.json',
      'openapi3-ts already present for spec typing',
    ],
    addIfNeeded: [
      'OpenAPI 3.1 schema validator in dev/test only',
      'Small route metadata helper in api/src/platform/api/v1',
    ],
    avoidForWeekOne: [
      'Hand-written OpenAPI files',
      'Mounting existing internal route handlers under /api/v1',
    ],
    rationale: 'This is mostly extending what Ship already has. The new work is the public route metadata and fitness tests, not a new web framework.',
  },
  {
    area: 'OAuth and tokens',
    useNow: [
      'Node crypto for random ids, PKCE SHA-256, and token generation',
      'bcryptjs already present for client_secret hashing',
      'Postgres tables via existing pg pool and migration style',
      'Existing Ship session auth for the consent screen user',
    ],
    addIfNeeded: [
      'A tiny token-family service for refresh rotation',
      'crypto.randomUUID or uuid, both are available',
    ],
    avoidForWeekOne: [
      'Auth0, Ory Hydra, or node-oauth2-server',
      'JWT access tokens unless you really want stateless validation',
    ],
    rationale: 'The PRD wants a minimal hand-rolled OAuth server for learning. Opaque random tokens hashed in Postgres are easier to revoke, audit, expire, and rotate correctly.',
  },
  {
    area: 'Scopes and rate limits',
    useNow: [
      'Scopes-as-data registry in TypeScript',
      'Custom requireScope(scope) Express middleware',
      'Small in-memory token bucket for MVP',
      'Public audit rows in Postgres',
    ],
    addIfNeeded: [
      'Postgres-backed token bucket if restarts matter',
      '@upstash/ratelimit only if you choose an external Redis path',
    ],
    avoidForWeekOne: [
      'Only express-rate-limit globally',
      'Hard-coded scope checks inside handlers',
    ],
    rationale: 'The existing express-rate-limit protects the app generally, but public API limits need per-app and per-token accounting plus response headers.',
  },
  {
    area: 'Webhooks and eventing',
    useNow: [
      'IEventBus interface with in-process implementation',
      'Node crypto.createHmac for HMAC-SHA256 signatures',
      'Postgres webhook_events, subscriptions, and deliveries tables',
      'Deterministic scheduler with injectable clock for tests',
    ],
    addIfNeeded: [
      'Postgres outbox with SELECT ... FOR UPDATE SKIP LOCKED',
      'BullMQ + Redis after the MVP if worker durability matters',
      'Inngest or SQS for production deployment later',
    ],
    avoidForWeekOne: [
      'setTimeout sleeps in tests',
      'Synchronous subscriber POSTs inside the user request',
      'Signing parsed JSON instead of the raw body bytes',
    ],
    rationale: 'The event bus is the topic layer. The delivery queue is the retry/DLQ layer. You can keep both in-process first, as long as delivery evidence is persisted.',
  },
  {
    area: 'SDK and CLI',
    useNow: [
      'New pnpm workspace packages: sdk and integrations/cli',
      'TypeScript strict mode and Node 20 fetch',
      'Hand-written SDK clients parity-tested against OpenAPI',
      'commander for the CLI if you want one small dependency',
    ],
    addIfNeeded: [
      'tsx for dev execution, already used in the repo',
      'tsup only if package publishing ergonomics become painful',
    ],
    avoidForWeekOne: [
      'Generated SDK as the only client surface',
      'CLI importing api/src internals',
      'Heavy CLI frameworks before ship login works',
    ],
    rationale: 'A small hand-written SDK will feel better and is easier to defend. The guardrail is a parity test that fails when OpenAPI and SDK drift.',
  },
  {
    area: 'Testing and drills',
    useNow: [
      'Vitest for unit and fitness tests',
      'Supertest for Express route tests',
      'Playwright for auth-code consent flow',
      'Existing e2e patterns and build scripts',
    ],
    addIfNeeded: [
      'A tiny local webhook listener in node:http for TTFE',
      'Fake clock helper for retry scheduler tests',
    ],
    avoidForWeekOne: [
      'Real network sleeps for retry tests',
      'Manual Postman-only verification',
    ],
    rationale: 'The PRD is graded by proof. The fastest path is to turn each contract promise into a fitness test early.',
  },
  {
    area: 'Developer portal',
    useNow: [
      'Existing React + Vite app',
      'Existing TanStack Query usage',
      'Existing dark operational UI patterns',
      'Public API dogfooding where practical',
    ],
    addIfNeeded: [
      'Server-side pagination for delivery logs',
      'Virtualized list only if logs get visually heavy',
    ],
    avoidForWeekOne: [
      'A separate portal app',
      'A large design system migration',
    ],
    rationale: 'The portal is a Ship feature, not a new product. Keep it compact: apps, secret rotation, subscriptions, deliveries, replay.',
  },
];

const sequence = [
  {
    day: 'Day 1',
    title: 'Contract foundation',
    items: ['New /api/v1 router', 'ScopeRegistry', 'ApiError middleware', 'route metadata', 'lint boundary'],
  },
  {
    day: 'Day 2',
    title: 'OAuth and MVP documents',
    items: ['OAuth apps', 'Auth Code + PKCE', 'bearer tokens', 'documents read/write', 'OpenAPI 3.1'],
  },
  {
    day: 'Day 3',
    title: 'SDK and device flow',
    items: ['ShipClient.me()', 'documents client', 'typed errors', 'Device Grant', 'CLI login'],
  },
  {
    day: 'Day 4',
    title: 'Webhook spine',
    items: ['event registry', 'IEventBus', 'subscriptions', 'signer', 'retry scheduler', 'delivery log'],
  },
  {
    day: 'Day 5',
    title: 'Proof loop',
    items: ['ship docs create', 'ship webhooks tail', 'TTFE drill', 'SDK verifier', 'spec parity CI'],
  },
  {
    day: 'Weekend',
    title: 'Portal and agent',
    items: ['developer portal', 'replay UX', 'agent OAuth app', 'audit proof', 'architecture doc'],
  },
];

const eventDiagramTabs: { id: EventDiagramId; label: string; description: string }[] = [
  {
    id: 'happy',
    label: 'Happy path',
    description: 'A write commits once, then the eventing layer independently turns that fact into signed deliveries.',
  },
  {
    id: 'fanout',
    label: 'Fanout',
    description: 'One domain event can produce many deliveries, each with its own attempt history and recovery path.',
  },
  {
    id: 'retry',
    label: 'Retry and DLQ',
    description: 'Subscriber response codes decide whether a delivery is done, retried, or moved to dead letter.',
  },
  {
    id: 'replay',
    label: 'Replay',
    description: 'Replay should create a new delivery attempt while preserving the original event and idempotency key.',
  },
  {
    id: 'outbox',
    label: 'Outbox upgrade',
    description: 'The week-one in-process event bus can grow into a durable worker without changing the public API contract.',
  },
];

const userFlows: UserFlow[] = [
  {
    id: 'ttfe',
    label: 'First event drill',
    actor: 'A developer on a clean machine',
    moment: 'They have never used Ship before and want proof that the platform loop works.',
    feeling: 'This should feel like Stripe-quality onboarding: install, login, create, receive, verify.',
    transcript: [
      '$ pnpm install @ship/sdk',
      '$ pnpm dlx @ship/cli login',
      'Open https://ship.example.com/oauth/device and enter code: X7KQ-LM2P',
      'Waiting for authorization... authorized',
      '$ ship webhooks listen --event document.created',
      'Listening at https://dev-tunnel.example/webhook',
      '$ ship docs create --title "hello platform"',
      'created doc_456',
      'document.created received, signature verified',
    ],
    shipDoes: [
      'Issues a device_code and user_code.',
      'Polls return authorization_pending, then tokens after the user approves.',
      'Stores a webhook subscription with a signing secret shown once.',
      'Creates the document through /api/v1 and publishes document.created.',
      'Signs the raw event payload and records the delivery attempt.',
    ],
    externalAppDoes: [
      'Persists the OAuth token in an ITokenStore.',
      'Runs a local listener or tunnel for the webhook target URL.',
      'Calls verifyWebhook(headers, rawBody, secret) before trusting the payload.',
    ],
    successSignal: 'The developer sees a verified signed event in the terminal in seconds.',
    risk: 'If any step needs internal credentials, direct database access, or private routes, the platform contract is not real yet.',
  },
  {
    id: 'cli-daily',
    label: 'Daily CLI work',
    actor: 'A power user or automation-heavy developer',
    moment: 'They want Ship data in scripts without opening the UI.',
    feeling: 'The CLI should feel boring and dependable: no token juggling, no cursor handling, clear errors.',
    transcript: [
      '$ ship login',
      'Already logged in as maya@example.com',
      '$ ship docs ls --limit 3',
      'doc_123  API launch notes',
      'doc_456  hello platform',
      'doc_789  OAuth rollout checklist',
      '$ ship docs get doc_456 --json',
      '{ "id": "doc_456", "title": "hello platform" }',
    ],
    shipDoes: [
      'Validates bearer tokens on /api/v1 routes.',
      'Applies documents:read or documents:write scopes.',
      'Returns cursor pagination and rate-limit headers.',
      'Writes public audit rows for every CLI call.',
    ],
    externalAppDoes: [
      'Uses SDK async iterators so scripts never see cursors unless they ask.',
      'Handles typed SDK errors like auth, rate_limit, not_found, and validation.',
    ],
    successSignal: 'A shell script can list, read, and create documents with stable JSON output.',
    risk: 'If CLI output is pretty-only or errors are opaque strings, integrations become fragile quickly.',
  },
  {
    id: 'browser-app',
    label: 'Browser app',
    actor: 'A third-party SaaS building a Ship document picker',
    moment: 'Their user clicks "Connect Ship" inside the partner app.',
    feeling: 'The user should understand scopes and land back in the partner app without copying secrets.',
    transcript: [
      'Partner app redirects to /oauth/authorize',
      'Ship shows consent: Read your documents',
      'User approves',
      'Browser returns to https://partner.example/callback?code=...',
      'Partner exchanges code + PKCE verifier for tokens',
      'Partner calls client.documents.iterate()',
    ],
    shipDoes: [
      'Requires a registered redirect_uri.',
      'Stores code_challenge at authorize time.',
      'Rejects wrong code_verifier with invalid_grant.',
      'Issues tokens scoped to what the user approved.',
    ],
    externalAppDoes: [
      'Uses Authorization Code + PKCE, not device flow.',
      'Stores tokens in a browser-aware ITokenStore or backend session.',
      'Shows Ship documents in its own UI.',
    ],
    successSignal: 'The partner app lists Ship documents without ever seeing a user password or broad secret.',
    risk: 'Redirect URI mismatch, clickjacking on consent, and incremental scope upgrades need explicit behavior.',
  },
  {
    id: 'slack',
    label: 'Slack notifier',
    actor: 'A team admin connecting Ship to Slack',
    moment: 'They want document.created and issue.assigned messages in a channel.',
    feeling: 'The admin should configure once, then trust that Ship will retry transient failures.',
    transcript: [
      '$ ship login',
      '$ ship webhooks create --event issue.assigned --target https://slack-app.example/ship',
      'subscription sub_123 created',
      'signing secret: whsec_once_...',
      'Ship issue assigned to Maya',
      'Slack channel receives: Ship issue assigned',
    ],
    shipDoes: [
      'Stores the target URL and hashed signing secret.',
      'Publishes issue.assigned from the domain write path.',
      'Retries 5xx or timeouts and dead-letters permanent failures.',
      'Shows delivery status in the developer portal.',
    ],
    externalAppDoes: [
      'Verifies Ship-Signature before posting to Slack.',
      'Maps Ship event types to Slack message templates.',
      'Dedupes by Idempotency-Key on replay.',
    ],
    successSignal: 'A Ship action becomes a Slack message, with delivery evidence visible in Ship.',
    risk: 'Slack OAuth and channel permissions are integration concerns; Ship only guarantees signed outbound events.',
  },
  {
    id: 'github',
    label: 'GitHub bridge',
    actor: 'A developer tooling app linking Ship issues to pull requests',
    moment: 'They want Ship issue status to update when a PR moves.',
    feeling: 'This should feel like two platforms talking through explicit contracts, not secret backdoors.',
    transcript: [
      'GitHub App receives pull_request.opened',
      'Bridge app maps PR to Ship issue',
      '$ ship issues update issue_42 --status in_review',
      'Ship emits issue.status_changed',
      'Bridge receives signed event and comments back on GitHub',
    ],
    shipDoes: [
      'Accepts issue writes through /api/v1 with issues:write scope.',
      'Publishes issue.status_changed from the issue service.',
      'Audits the bridge app client_id and user context.',
    ],
    externalAppDoes: [
      'Consumes GitHub webhooks separately.',
      'Calls Ship through @ship/sdk only.',
      'Receives Ship outbound webhooks for status changes.',
    ],
    successSignal: 'A PR and Ship issue stay in sync with audit rows on both sides.',
    risk: 'Do not confuse inbound GitHub webhooks with Ship outbound webhooks. The bridge owns that translation.',
  },
  {
    id: 'agent',
    label: 'Agent as citizen',
    actor: "Ship's first-party agent",
    moment: 'The agent needs the same capabilities external apps use.',
    feeling: 'It should feel less magical and more accountable: same scopes, same limits, same audit trail.',
    transcript: [
      'Ship seeds first-party OAuth app: ship-agent',
      'Agent receives scoped token through server-side bootstrap',
      'Agent calls new ShipClient({ token })',
      'Agent reads documents through /api/v1/documents',
      'Agent writes recommendation through /api/v1/documents',
      'Audit log shows client_id=ship-agent',
    ],
    shipDoes: [
      'Treats the agent like an OAuth app, not a privileged internal caller.',
      'Applies public scopes and rate limits.',
      'Writes public audit rows for agent actions.',
    ],
    externalAppDoes: [
      'There may be no external company here; the point is dogfooding the same SDK and public API.',
      'The agent can still be feature-flagged against the old direct path during migration.',
    ],
    successSignal: 'You can prove the agent entered through the front door by querying the audit trail.',
    risk: 'If one agent action still imports domain services directly, the architectural payoff is incomplete.',
  },
];

const externalAppScenarios = [
  {
    title: 'Local developer script',
    user: 'One developer automating their own workflow.',
    needs: 'Device login, docs list/get/create, typed errors, file token store.',
  },
  {
    title: 'Partner SaaS dashboard',
    user: 'A product used by many Ship customers.',
    needs: 'Auth Code + PKCE, consent screen, refresh rotation, per-app audit.',
  },
  {
    title: 'Team notification app',
    user: 'Workspace admin sending Ship events into Slack, Teams, or Discord.',
    needs: 'Webhook subscriptions, signing secrets, retries, DLQ, replay.',
  },
  {
    title: 'Devtools bridge',
    user: 'Engineering team connecting Ship issues to GitHub, GitLab, or Linear.',
    needs: 'Issue scopes, outbound webhooks, idempotency keys, bidirectional mapping.',
  },
  {
    title: 'Internal first-party agent',
    user: 'Ship itself, proving the platform contract is good enough for its own agent.',
    needs: 'Seeded OAuth app, SDK-only calls, public audit proof, feature flag.',
  },
];

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(value);
}

function formatStorage(gb: number): string {
  if (gb < 1) return `${(gb * 1024).toFixed(0)} MB`;
  return `${gb.toFixed(1)} GB`;
}

function PlugforgeArchitectureLab() {
  const [selectedArchitectureId, setSelectedArchitectureId] = useState<ArchitectureId>('inprocess');
  const [selectedArea, setSelectedArea] = useState<DecisionArea | 'All'>('All');
  const [selectedEventDiagram, setSelectedEventDiagram] = useState<EventDiagramId>('happy');
  const [selectedUserFlowId, setSelectedUserFlowId] = useState<UserFlowId>('ttfe');
  const [selectedEdgeCase, setSelectedEdgeCase] = useState(0);
  const [checkedItems, setCheckedItems] = useState<Set<string>>(() => new Set());
  const [users, setUsers] = useState(1000);
  const [fanout, setFanout] = useState(1.5);
  const [failureRate, setFailureRate] = useState(3);
  const [retentionDays, setRetentionDays] = useState(30);

  const selectedArchitecture = architectures.find((architecture) => architecture.id === selectedArchitectureId) ?? architectures[0];
  const visibleDecisions = selectedArea === 'All'
    ? decisions
    : decisions.filter((decision) => decision.area === selectedArea);
  const activeEventDiagram = eventDiagramTabs.find((diagram) => diagram.id === selectedEventDiagram) ?? eventDiagramTabs[0];
  const activeUserFlow = userFlows.find((flow) => flow.id === selectedUserFlowId) ?? userFlows[0];
  const activeEdgeCase = edgeCases[selectedEdgeCase] ?? edgeCases[0];
  const completion = Math.round((checkedItems.size / checklist.length) * 100);

  const loadModel = useMemo(() => {
    const apiCalls = users * 200;
    const writeEvents = users * 10;
    const deliveries = writeEvents * fanout;
    const avgAttempts = 1 + (failureRate / 100) * 2.2;
    const deliveryRows = deliveries * avgAttempts * retentionDays;
    const auditRows = apiCalls * retentionDays;
    const storageGb = (deliveryRows * 1500 + auditRows * 900) / 1024 / 1024 / 1024;
    const ciCostSignal = users >= 10000 ? 'Plan Redis or queue-backed delivery' : users >= 1000 ? 'Postgres-backed scheduler is enough' : 'In-process scheduler is acceptable for demo';

    return {
      apiCalls,
      writeEvents,
      deliveries,
      avgAttempts,
      deliveryRows,
      auditRows,
      storageGb,
      ciCostSignal,
    };
  }, [failureRate, fanout, retentionDays, users]);

  const toggleChecklistItem = (id: string) => {
    setCheckedItems((previous) => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  return (
    <main className="h-screen overflow-y-auto bg-[#101114] text-[#f6f2ea]">
      <section className="border-b border-[#2a2f34] bg-[#15171b]">
        <div className="mx-auto flex max-w-7xl flex-col gap-8 px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <p className="text-sm font-semibold uppercase text-[#7dd3fc]">Plugforge planning lab</p>
              <h1 className="mt-3 text-4xl font-semibold leading-tight text-[#fffaf0] md:text-6xl">
                Make Ship feel like a platform before you write the platform.
              </h1>
              <p className="mt-5 max-w-2xl text-base leading-7 text-[#c8c1b4] md:text-lg">
                This page turns the PRD into an implementation cockpit: compare architectures, walk the system map,
                pressure-test edge cases, and track the proof gates that make the OAuth, API, webhook, SDK, portal,
                and agent story hold together.
              </p>
            </div>
            <div className="grid w-full grid-cols-3 gap-2 rounded-lg border border-[#343a40] bg-[#0d0f12] p-2 lg:w-[28rem]">
              {architectures.map((architecture) => (
                <button
                  key={architecture.id}
                  type="button"
                  onClick={() => setSelectedArchitectureId(architecture.id)}
                  aria-pressed={selectedArchitectureId === architecture.id}
                  className={`min-h-16 rounded-md px-3 py-2 text-left text-sm transition ${
                    selectedArchitectureId === architecture.id
                      ? 'bg-[#0f5f86] text-white shadow-[0_0_0_1px_rgba(125,211,252,0.35)]'
                      : 'bg-[#171a1f] text-[#c8c1b4] hover:bg-[#20252b]'
                  }`}
                >
                  <span className="block font-semibold">{architecture.name.split(' ')[0]}</span>
                  <span className="mt-1 block text-xs opacity-80">{architecture.id === 'inprocess' ? 'Week-one' : architecture.id === 'durable' ? 'Durable' : 'Future'}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-4">
            {[
              ['MVP hard gate', 'OAuth app, PKCE, bearer middleware, documents API, ApiError, scopes, OpenAPI, SDK me().'],
              ['Signature proof', 'Clean install -> device login -> create document -> receive verified webhook.'],
              ['Non-negotiable boundary', '/api/v1 is a public contract layer, not a remount of internal handlers.'],
              ['Final payoff', 'The agent becomes an OAuth app using the SDK and public audit trail.'],
            ].map(([title, body]) => (
              <div key={title} className="min-h-32 rounded-lg border border-[#343a40] bg-[#1b1f24] p-4">
                <h2 className="text-sm font-semibold text-[#fffaf0]">{title}</h2>
                <p className="mt-2 text-sm leading-6 text-[#b8b0a2]">{body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34]">
        <div className="mx-auto grid max-w-7xl gap-6 px-5 py-8 lg:grid-cols-[1.1fr_0.9fr] lg:px-8">
          <div>
            <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
              <div>
                <p className="text-sm font-semibold uppercase text-[#8bd8bd]">Architecture map</p>
                <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">{selectedArchitecture.name}</h2>
              </div>
              <p className="max-w-xl text-sm leading-6 text-[#b8b0a2]">{selectedArchitecture.posture}</p>
            </div>

            <div className="mt-6 grid gap-3 xl:grid-cols-5">
              <ArchitectureLane title="Developer clients" items={selectedArchitecture.map.clients} tone="blue" />
              <ArchitectureLane title="Public edge" items={selectedArchitecture.map.edge} tone="teal" />
              <ArchitectureLane title="Domain core" items={selectedArchitecture.map.core} tone="amber" />
              <ArchitectureLane title="Eventing" items={selectedArchitecture.map.events} tone="rose" />
              <ArchitectureLane title="Evidence" items={selectedArchitecture.map.evidence} tone="green" />
            </div>

            <div className="mt-4 grid gap-3 md:grid-cols-4">
              {['SDK calls /api/v1', 'Routes call services', 'Writes publish events', 'Tests prove contract'].map((step, index) => (
                <div key={step} className="flex min-h-16 items-center gap-3 rounded-lg border border-[#343a40] bg-[#171a1f] p-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#24313a] text-sm font-semibold text-[#7dd3fc]">
                    {index + 1}
                  </span>
                  <span className="text-sm text-[#d8d1c3]">{step}</span>
                </div>
              ))}
            </div>
          </div>

          <aside className="rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
            <h3 className="text-lg font-semibold text-[#fffaf0]">How to use this option</h3>
            <p className="mt-3 text-sm leading-6 text-[#c8c1b4]">{selectedArchitecture.bestFor}</p>
            <div className="mt-5 border-t border-[#343a40] pt-5">
              <h4 className="text-sm font-semibold text-[#f6c177]">Implementation moves</h4>
              <ul className="mt-3 space-y-3">
                {selectedArchitecture.moves.map((move) => (
                  <li key={move} className="text-sm leading-6 text-[#d8d1c3]">{move}</li>
                ))}
              </ul>
            </div>
            <div className="mt-5 border-t border-[#343a40] pt-5">
              <h4 className="text-sm font-semibold text-[#f5a3a3]">Tradeoffs to defend</h4>
              <ul className="mt-3 space-y-3">
                {selectedArchitecture.tradeoffs.map((tradeoff) => (
                  <li key={tradeoff} className="text-sm leading-6 text-[#d8d1c3]">{tradeoff}</li>
                ))}
              </ul>
              <p className="mt-4 rounded-md border border-[#5f3b3b] bg-[#251819] p-3 text-sm leading-6 text-[#f0c4c4]">
                {selectedArchitecture.caution}
              </p>
            </div>
          </aside>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#101114]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <p className="text-sm font-semibold uppercase text-[#f5a3a3]">Eventing diagrams</p>
              <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">The webhook system is not a side effect. It is a receipt machine.</h2>
              <p className="mt-3 text-sm leading-6 text-[#b8b0a2]">
                Treat every event as a committed fact, every delivery as an auditable attempt, and every replay as a new attempt
                against the same fact. That mental model keeps retries, DLQs, and subscriber dedupe sane.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {eventDiagramTabs.map((diagram) => (
                <button
                  key={diagram.id}
                  type="button"
                  onClick={() => setSelectedEventDiagram(diagram.id)}
                  aria-pressed={selectedEventDiagram === diagram.id}
                  className={`min-h-10 rounded-md border px-3 text-sm transition ${
                    selectedEventDiagram === diagram.id
                      ? 'border-[#f5a3a3] bg-[#321d1f] text-[#ffe4e4]'
                      : 'border-[#343a40] bg-[#1b1f24] text-[#c8c1b4] hover:bg-[#20252b]'
                  }`}
                >
                  {diagram.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-6 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
            <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
              <div>
                <h3 className="text-xl font-semibold text-[#fffaf0]">{activeEventDiagram.label}</h3>
                <p className="mt-2 max-w-3xl text-sm leading-6 text-[#c8c1b4]">{activeEventDiagram.description}</p>
              </div>
              <span className="rounded-md border border-[#343a40] bg-[#111318] px-3 py-2 text-sm text-[#b8b0a2]">
                Diagram {eventDiagramTabs.findIndex((diagram) => diagram.id === selectedEventDiagram) + 1} of {eventDiagramTabs.length}
              </span>
            </div>

            <div className="mt-6">
              {selectedEventDiagram === 'happy' && <HappyPathEventDiagram />}
              {selectedEventDiagram === 'fanout' && <FanoutEventDiagram />}
              {selectedEventDiagram === 'retry' && <RetryEventDiagram />}
              {selectedEventDiagram === 'replay' && <ReplayEventDiagram />}
              {selectedEventDiagram === 'outbox' && <OutboxEventDiagram />}
            </div>
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#15171b]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <p className="text-sm font-semibold uppercase text-[#8bd8bd]">User flows</p>
              <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">Feel what developers and external apps are trying to do.</h2>
              <p className="mt-3 text-sm leading-6 text-[#b8b0a2]">
                The platform is successful when each actor can form a loop: authenticate, call the public API, subscribe to events,
                verify deliveries, and recover from failure without asking for a private shortcut.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {userFlows.map((flow) => (
                <button
                  key={flow.id}
                  type="button"
                  onClick={() => setSelectedUserFlowId(flow.id)}
                  aria-pressed={selectedUserFlowId === flow.id}
                  className={`min-h-10 rounded-md border px-3 text-sm transition ${
                    selectedUserFlowId === flow.id
                      ? 'border-[#8bd8bd] bg-[#10251f] text-[#e5fff0]'
                      : 'border-[#343a40] bg-[#1b1f24] text-[#c8c1b4] hover:bg-[#20252b]'
                  }`}
                >
                  {flow.label}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-6 grid gap-5 lg:grid-cols-[1.05fr_0.95fr]">
            <div className="rounded-lg border border-[#343a40] bg-[#101114] p-5">
              <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div>
                  <p className="text-sm font-semibold uppercase text-[#7dd3fc]">{activeUserFlow.actor}</p>
                  <h3 className="mt-2 text-2xl font-semibold text-[#fffaf0]">{activeUserFlow.label}</h3>
                  <p className="mt-3 text-sm leading-6 text-[#c8c1b4]">{activeUserFlow.moment}</p>
                </div>
                <span className="rounded-md border border-[#343a40] bg-[#171a1f] px-3 py-2 text-sm text-[#b8b0a2]">
                  Flow {userFlows.findIndex((flow) => flow.id === activeUserFlow.id) + 1} of {userFlows.length}
                </span>
              </div>

              <div className="mt-5 rounded-lg border border-[#284d63] bg-[#071018]">
                <div className="flex min-h-10 items-center gap-2 border-b border-[#284d63] px-4">
                  <span className="h-3 w-3 rounded-full bg-[#f5a3a3]" />
                  <span className="h-3 w-3 rounded-full bg-[#f6c177]" />
                  <span className="h-3 w-3 rounded-full bg-[#8bd8bd]" />
                  <span className="ml-2 text-xs font-semibold uppercase text-[#9ad8ff]">Developer terminal</span>
                </div>
                <div className="overflow-x-auto p-4">
                  <pre className="min-w-full whitespace-pre-wrap break-words font-mono text-sm leading-7 text-[#d8f3ff]">
                    {activeUserFlow.transcript.join('\n')}
                  </pre>
                </div>
              </div>

              <div className="mt-5 rounded-lg border border-[#235943] bg-[#10241a] p-4">
                <h4 className="text-sm font-semibold uppercase text-[#93e2b7]">What it should feel like</h4>
                <p className="mt-2 text-sm leading-6 text-[#d8d1c3]">{activeUserFlow.feeling}</p>
              </div>
            </div>

            <div className="grid gap-4">
              <FlowDetailPanel title="What Ship does" tone="teal" items={activeUserFlow.shipDoes} />
              <FlowDetailPanel title="What the app does" tone="amber" items={activeUserFlow.externalAppDoes} />
              <div className="grid gap-4 md:grid-cols-2">
                <FlowSignalCard title="Success signal" body={activeUserFlow.successSignal} tone="green" />
                <FlowSignalCard title="Watch out" body={activeUserFlow.risk} tone="rose" />
              </div>
            </div>
          </div>

          <div className="mt-6 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
            <h3 className="text-xl font-semibold text-[#fffaf0]">External app scenarios to design for</h3>
            <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
              {externalAppScenarios.map((scenario) => (
                <article key={scenario.title} className="min-h-52 rounded-md border border-[#343a40] bg-[#111318] p-4">
                  <h4 className="text-sm font-semibold text-[#fffaf0]">{scenario.title}</h4>
                  <p className="mt-3 text-sm leading-6 text-[#c8c1b4]">{scenario.user}</p>
                  <p className="mt-3 text-sm font-semibold text-[#8bd8bd]">Needs</p>
                  <p className="mt-1 text-sm leading-6 text-[#d8d1c3]">{scenario.needs}</p>
                </article>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#13161a]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <p className="text-sm font-semibold uppercase text-[#f6c177]">Decision cockpit</p>
              <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">The choices that change the implementation.</h2>
            </div>
            <div className="flex flex-wrap gap-2">
              {decisionAreas.map((area) => (
                <button
                  key={area}
                  type="button"
                  onClick={() => setSelectedArea(area)}
                  aria-pressed={selectedArea === area}
                  className={`min-h-10 rounded-md border px-3 text-sm transition ${
                    selectedArea === area
                      ? 'border-[#f6c177] bg-[#332813] text-[#fff4d6]'
                      : 'border-[#343a40] bg-[#1b1f24] text-[#c8c1b4] hover:bg-[#20252b]'
                  }`}
                >
                  {area}
                </button>
              ))}
            </div>
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-3">
            {visibleDecisions.map((decision) => (
              <article key={`${decision.area}-${decision.title}`} className="min-h-72 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
                <div className="flex items-start justify-between gap-3">
                  <h3 className="text-lg font-semibold text-[#fffaf0]">{decision.title}</h3>
                  <span className="shrink-0 rounded-md bg-[#24313a] px-2 py-1 text-xs font-semibold text-[#9ad8ff]">{decision.area}</span>
                </div>
                <p className="mt-4 text-sm font-semibold text-[#8bd8bd]">Recommendation</p>
                <p className="mt-2 text-sm leading-6 text-[#d8d1c3]">{decision.recommendation}</p>
                <p className="mt-4 text-sm font-semibold text-[#f6c177]">Alternatives</p>
                <p className="mt-2 text-sm leading-6 text-[#b8b0a2]">{decision.alternatives.join(' / ')}</p>
                <p className="mt-4 text-sm font-semibold text-[#f5a3a3]">Watch</p>
                <p className="mt-2 text-sm leading-6 text-[#d8d1c3]">{decision.watch}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34]">
        <div className="mx-auto grid max-w-7xl gap-6 px-5 py-8 lg:grid-cols-[22rem_1fr] lg:px-8">
          <div>
            <p className="text-sm font-semibold uppercase text-[#f5a3a3]">Edge-case drills</p>
            <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">Make failure behavior boring before it becomes real.</h2>
            <div className="mt-6 grid max-h-[34rem] gap-2 overflow-y-auto pr-1">
              {edgeCases.map((edgeCase, index) => (
                <button
                  key={edgeCase.title}
                  type="button"
                  onClick={() => setSelectedEdgeCase(index)}
                  aria-pressed={selectedEdgeCase === index}
                  className={`min-h-14 rounded-md border px-3 py-2 text-left transition ${
                    selectedEdgeCase === index
                      ? 'border-[#f5a3a3] bg-[#321d1f] text-[#ffe4e4]'
                      : 'border-[#343a40] bg-[#1b1f24] text-[#c8c1b4] hover:bg-[#20252b]'
                  }`}
                >
                  <span className="block text-sm font-semibold">{edgeCase.title}</span>
                  <span className="mt-1 block text-xs opacity-80">{edgeCase.area}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-lg border border-[#343a40] bg-[#1b1f24] p-6">
            <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
              <div>
                <span className="rounded-md bg-[#321d1f] px-2 py-1 text-xs font-semibold text-[#f5a3a3]">{activeEdgeCase.area}</span>
                <h3 className="mt-4 text-3xl font-semibold text-[#fffaf0]">{activeEdgeCase.title}</h3>
              </div>
              <span className="rounded-md border border-[#343a40] px-3 py-2 text-sm text-[#b8b0a2]">
                Drill {selectedEdgeCase + 1} of {edgeCases.length}
              </span>
            </div>

            <div className="mt-8 grid gap-4 md:grid-cols-3">
              <EdgePanel title="Trigger" body={activeEdgeCase.trigger} />
              <EdgePanel title="Implementation response" body={activeEdgeCase.plan} />
              <EdgePanel title="Proof to require" body={activeEdgeCase.proof} />
            </div>

            <div className="mt-8 rounded-lg border border-[#343a40] bg-[#111318] p-5">
              <h4 className="text-sm font-semibold uppercase text-[#8bd8bd]">Failure path template</h4>
              <div className="mt-4 grid gap-3 md:grid-cols-5">
                {['Detect', 'Classify', 'Return contract', 'Persist evidence', 'Expose recovery'].map((label, index) => (
                  <div key={label} className="min-h-20 rounded-md border border-[#2f373d] bg-[#171a1f] p-3">
                    <p className="text-xs font-semibold text-[#7dd3fc]">Step {index + 1}</p>
                    <p className="mt-2 text-sm text-[#d8d1c3]">{label}</p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#13161a]">
        <div className="mx-auto grid max-w-7xl gap-6 px-5 py-8 lg:grid-cols-[1fr_24rem] lg:px-8">
          <div>
            <p className="text-sm font-semibold uppercase text-[#8bd8bd]">Implementation sequence</p>
            <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">A slice order that keeps the contract honest.</h2>
            <div className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {sequence.map((slice) => (
                <article key={slice.day} className="min-h-56 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
                  <p className="text-sm font-semibold text-[#7dd3fc]">{slice.day}</p>
                  <h3 className="mt-2 text-xl font-semibold text-[#fffaf0]">{slice.title}</h3>
                  <ul className="mt-4 space-y-2">
                    {slice.items.map((item) => (
                      <li key={item} className="text-sm leading-6 text-[#c8c1b4]">{item}</li>
                    ))}
                  </ul>
                </article>
              ))}
            </div>
          </div>

          <aside className="rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
            <div className="flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-semibold uppercase text-[#f6c177]">Readiness</p>
                <h3 className="mt-2 text-2xl font-semibold text-[#fffaf0]">{completion}%</h3>
              </div>
              <div className="h-3 flex-1 rounded-md bg-[#2b3036]">
                <div className="h-3 rounded-md bg-[#0f8f6f]" style={{ width: `${completion}%` }} />
              </div>
            </div>
            <div className="mt-5 max-h-[34rem] space-y-5 overflow-y-auto pr-1">
              {['MVP gate', 'Complete platform', 'Evidence'].map((group) => (
                <div key={group}>
                  <h4 className="text-sm font-semibold text-[#fffaf0]">{group}</h4>
                  <div className="mt-2 space-y-2">
                    {checklist.filter((item) => item.group === group).map((item) => (
                      <label key={item.id} className="flex min-h-14 cursor-pointer items-start gap-3 rounded-md border border-[#343a40] bg-[#171a1f] p-3">
                        <input
                          type="checkbox"
                          checked={checkedItems.has(item.id)}
                          onChange={() => toggleChecklistItem(item.id)}
                          className="mt-1 h-4 w-4 accent-[#0f8f6f]"
                        />
                        <span className="text-sm leading-5 text-[#d8d1c3]">{item.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </aside>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#101114]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div>
              <p className="text-sm font-semibold uppercase text-[#9ad8ff]">Technology choices</p>
              <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">Mostly extend Ship. Add libraries only where they buy proof.</h2>
            </div>
            <p className="max-w-2xl text-sm leading-6 text-[#b8b0a2]">
              The core stack is already right: Express, TypeScript, Postgres, Zod, React, Playwright, Vitest, and Supertest.
              The new technology decisions are mostly about contract generation, OAuth correctness, delivery reliability, and SDK ergonomics.
            </p>
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            {technologyChoices.map((choice) => (
              <TechChoiceCard key={choice.area} choice={choice} />
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
            <div>
              <p className="text-sm font-semibold uppercase text-[#7dd3fc]">Data model pressure points</p>
              <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">Tables are where product promises become recoverable facts.</h2>
            </div>
            <p className="max-w-2xl text-sm leading-6 text-[#b8b0a2]">
              The existing repo already has Postgres migrations, internal API tokens, sessions, audit services, and Zod OpenAPI generation.
              Plugforge adds public OAuth identity, public audit, and webhook evidence without making internal routes public.
            </p>
          </div>

          <div className="mt-6 grid gap-4 lg:grid-cols-2">
            {dataModel.map((table) => (
              <article key={table.name} className="rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
                <h3 className="font-mono text-lg text-[#fffaf0]">{table.name}</h3>
                <p className="mt-3 font-mono text-sm leading-6 text-[#8bd8bd]">{table.fields}</p>
                <p className="mt-4 text-sm leading-6 text-[#c8c1b4]">{table.concern}</p>
              </article>
            ))}
          </div>
        </div>
      </section>

      <section className="border-b border-[#2a2f34] bg-[#13161a]">
        <div className="mx-auto grid max-w-7xl gap-6 px-5 py-8 lg:grid-cols-[24rem_1fr] lg:px-8">
          <div>
            <p className="text-sm font-semibold uppercase text-[#f6c177]">Load and cost model</p>
            <h2 className="mt-2 text-2xl font-semibold text-[#fffaf0]">Feel the operational consequences of a few early choices.</h2>
            <div className="mt-6 space-y-5 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
              <RangeControl label="Users" value={users} min={100} max={100000} step={100} onChange={setUsers} display={formatNumber(users)} />
              <RangeControl label="Webhook fanout per write" value={fanout} min={0.5} max={5} step={0.1} onChange={setFanout} display={fanout.toFixed(1)} />
              <RangeControl label="Transient failure rate" value={failureRate} min={0} max={25} step={1} onChange={setFailureRate} display={`${failureRate}%`} />
              <RangeControl label="Log retention days" value={retentionDays} min={7} max={90} step={1} onChange={setRetentionDays} display={`${retentionDays}`} />
            </div>
          </div>

          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            <MetricCard label="API calls per day" value={formatNumber(loadModel.apiCalls)} detail="Public audit rows grow at this rate." />
            <MetricCard label="Write events per day" value={formatNumber(loadModel.writeEvents)} detail="Documents, issues, and sprints that can emit events." />
            <MetricCard label="Webhook deliveries per day" value={formatNumber(loadModel.deliveries)} detail="Fanout turns one write into many subscriber calls." />
            <MetricCard label="Average attempts" value={loadModel.avgAttempts.toFixed(2)} detail="Retries multiply delivery rows and queue pressure." />
            <MetricCard label="Retained delivery rows" value={formatNumber(loadModel.deliveryRows)} detail={`${retentionDays} day delivery-log footprint.`} />
            <MetricCard label="Storage signal" value={formatStorage(loadModel.storageGb)} detail={loadModel.ciCostSignal} />
          </div>
        </div>
      </section>

      <section className="bg-[#101114]">
        <div className="mx-auto max-w-7xl px-5 py-8 lg:px-8">
          <p className="text-sm font-semibold uppercase text-[#8bd8bd]">Architecture defense prompts</p>
          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            {[
              'Where exactly do authentication, authorization, rate limit, audit, and webhook publication attach on a public request?',
              'Which interfaces let the in-process webhook deliverer become a queue-backed worker without changing route handlers?',
              'How does the TTFE drill prove the SDK, OAuth, docs, webhooks, and signature verifier are one coherent contract?',
              'What breaks if the developer portal uses private internal endpoints instead of the public API?',
              'Which scopes does the agent need, and how do audit rows prove it no longer has a privileged shortcut?',
              'What public contract decision would be most expensive to change after developers integrate?',
            ].map((prompt) => (
              <div key={prompt} className="min-h-32 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5 text-sm leading-6 text-[#d8d1c3]">
                {prompt}
              </div>
            ))}
          </div>
        </div>
      </section>
    </main>
  );
}

function ArchitectureLane({ title, items, tone }: { title: string; items: string[]; tone: 'blue' | 'teal' | 'amber' | 'rose' | 'green' }) {
  const toneClasses = {
    blue: 'border-[#284d63] bg-[#13212b] text-[#9ad8ff]',
    teal: 'border-[#235248] bg-[#10251f] text-[#8bd8bd]',
    amber: 'border-[#5f4b22] bg-[#2a2112] text-[#f6c177]',
    rose: 'border-[#603436] bg-[#261719] text-[#f5a3a3]',
    green: 'border-[#235943] bg-[#10241a] text-[#93e2b7]',
  };

  return (
    <div className={`min-h-80 rounded-lg border p-4 ${toneClasses[tone]}`}>
      <h3 className="text-sm font-semibold uppercase">{title}</h3>
      <div className="mt-4 space-y-3">
        {items.map((item) => (
          <div key={item} className="min-h-14 rounded-md border border-white/10 bg-black/20 p-3 text-sm leading-5 text-[#f6f2ea]">
            {item}
          </div>
        ))}
      </div>
    </div>
  );
}

function HappyPathEventDiagram() {
  const steps = [
    {
      phase: '1',
      title: 'Domain write',
      body: 'Document service commits document.created in the same mental moment as the new document.',
      note: 'Route does not own the event.',
      tone: 'amber' as const,
    },
    {
      phase: '2',
      title: 'Event envelope',
      body: 'Event registry validates type, schema version, payload, and idempotency key.',
      note: 'This is the durable fact.',
      tone: 'blue' as const,
    },
    {
      phase: '3',
      title: 'IEventBus',
      body: 'The bus accepts the event without caring whether delivery is in-process or queue-backed.',
      note: 'DIP lives here.',
      tone: 'teal' as const,
    },
    {
      phase: '4',
      title: 'Subscription match',
      body: 'Each active app subscription for document.created becomes its own delivery row.',
      note: 'Fanout starts here.',
      tone: 'rose' as const,
    },
    {
      phase: '5',
      title: 'Signed POST',
      body: 'Deliverer signs timestamp plus raw body and sends Ship-Signature to the target URL.',
      note: 'SDK verifies this.',
      tone: 'green' as const,
    },
    {
      phase: '6',
      title: 'Evidence',
      body: 'Delivery log records status, latency, response excerpt, and attempt number.',
      note: 'Portal reads this.',
      tone: 'neutral' as const,
    },
  ];

  return (
    <div>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-6">
        {steps.map((step) => (
          <EventNode key={step.phase} {...step} />
        ))}
      </div>
      <DiagramCallout
        title="The important intuition"
        body="The user-facing request should finish after the domain write and event recording are safe. Webhook delivery is downstream evidence, not part of the create-document transaction."
      />
    </div>
  );
}

function FanoutEventDiagram() {
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_1.1fr_1.2fr]">
      <div className="rounded-lg border border-[#5f4b22] bg-[#2a2112] p-5">
        <p className="text-sm font-semibold uppercase text-[#f6c177]">One event</p>
        <h4 className="mt-3 font-mono text-xl text-[#fffaf0]">document.created</h4>
        <p className="mt-4 text-sm leading-6 text-[#d8d1c3]">
          The event has one event_id, one schema version, one occurred_at, and one idempotency key.
        </p>
        <div className="mt-5 rounded-md border border-[#5f4b22] bg-black/20 p-3 font-mono text-xs leading-5 text-[#f6d99d]">
          event_id: evt_123<br />
          type: document.created<br />
          idempotency_key: doc_456:create
        </div>
      </div>

      <div className="rounded-lg border border-[#603436] bg-[#261719] p-5">
        <p className="text-sm font-semibold uppercase text-[#f5a3a3]">Subscription matcher</p>
        <div className="mt-4 space-y-3">
          {['App A wants document.created', 'App B wants document.created', 'App C wants issue.assigned'].map((label, index) => (
            <div key={label} className={`rounded-md border p-3 text-sm ${index === 2 ? 'border-[#343a40] bg-[#171a1f] text-[#8a8a8a]' : 'border-[#7a3f43] bg-black/20 text-[#ffe4e4]'}`}>
              {label}
              <span className="mt-1 block text-xs">{index === 2 ? 'No delivery' : 'Create delivery row'}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-[#235943] bg-[#10241a] p-5">
        <p className="text-sm font-semibold uppercase text-[#93e2b7]">Many deliveries</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <DeliveryCard app="App A" target="https://a.example/webhook" attempt="delivery_1, attempt 1" />
          <DeliveryCard app="App B" target="https://b.example/hook" attempt="delivery_2, attempt 1" />
        </div>
        <p className="mt-5 text-sm leading-6 text-[#d8d1c3]">
          Fanout means reliability is per delivery, not per event. App A can succeed while App B retries.
        </p>
      </div>
    </div>
  );
}

function RetryEventDiagram() {
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_1.2fr_1fr]">
      <div className="rounded-lg border border-[#284d63] bg-[#13212b] p-5">
        <p className="text-sm font-semibold uppercase text-[#9ad8ff]">Attempt</p>
        <h4 className="mt-3 text-xl font-semibold text-[#fffaf0]">Send signed POST</h4>
        <p className="mt-4 text-sm leading-6 text-[#d8d1c3]">
          Each attempt has its own attempt_number, response_status, latency_ms, and response_excerpt.
        </p>
      </div>

      <div className="rounded-lg border border-[#343a40] bg-[#111318] p-5">
        <p className="text-sm font-semibold uppercase text-[#f6c177]">Classify response</p>
        <div className="mt-4 grid gap-3">
          <RetryBranch code="2xx" result="Success" detail="Mark delivery succeeded. No retry." tone="green" />
          <RetryBranch code="4xx" result="Permanent failure" detail="Move to DLQ, except documented transient codes like 429 if you choose." tone="rose" />
          <RetryBranch code="5xx or timeout" result="Transient failure" detail="Schedule next attempt at 1s, 4s, 16s, 1m, 5m, then 30m." tone="amber" />
        </div>
      </div>

      <div className="rounded-lg border border-[#603436] bg-[#261719] p-5">
        <p className="text-sm font-semibold uppercase text-[#f5a3a3]">Dead letter</p>
        <h4 className="mt-3 text-xl font-semibold text-[#fffaf0]">After attempt 6</h4>
        <p className="mt-4 text-sm leading-6 text-[#d8d1c3]">
          The portal shows the failed delivery, response excerpt, event type, target URL, and a replay action.
        </p>
        <div className="mt-5 rounded-md border border-[#7a3f43] bg-black/20 p-3 text-sm text-[#ffe4e4]">
          DLQ is not trash. It is the operator's recovery queue.
        </div>
      </div>
    </div>
  );
}

function ReplayEventDiagram() {
  const replaySteps = [
    ['Portal click', 'Operator chooses a failed delivery and clicks Replay.'],
    ['Replay endpoint', '/api/v1/webhooks/deliveries/:id/replay loads the original event.'],
    ['New attempt', 'A new signed POST is emitted with a new attempt record.'],
    ['Same dedupe key', 'The Idempotency-Key header stays tied to the original event.'],
    ['Subscriber dedupes', 'Consumer can ignore duplicate side effects while still returning 200.'],
  ];

  return (
    <div>
      <div className="grid gap-3 md:grid-cols-5">
        {replaySteps.map(([title, body], index) => (
          <div key={title} className="min-h-44 rounded-lg border border-[#343a40] bg-[#111318] p-4">
            <p className="text-xs font-semibold uppercase text-[#7dd3fc]">Replay step {index + 1}</p>
            <h4 className="mt-3 text-lg font-semibold text-[#fffaf0]">{title}</h4>
            <p className="mt-3 text-sm leading-6 text-[#c8c1b4]">{body}</p>
          </div>
        ))}
      </div>
      <div className="mt-4 grid gap-3 md:grid-cols-3">
        <InvariantCard label="Same" value="event_id" detail="The business fact is unchanged." />
        <InvariantCard label="Same" value="Idempotency-Key" detail="The subscriber can dedupe replayed side effects." />
        <InvariantCard label="New" value="delivery attempt" detail="The audit trail shows the replay as fresh evidence." />
      </div>
    </div>
  );
}

function OutboxEventDiagram() {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div className="rounded-lg border border-[#343a40] bg-[#111318] p-5">
        <p className="text-sm font-semibold uppercase text-[#8bd8bd]">Week-one implementation</p>
        <div className="mt-4 grid gap-3">
          {[
            ['Domain service', 'Commit document and publish event in the same process.'],
            ['In-process bus', 'Immediately match subscriptions and enqueue attempts.'],
            ['Postgres delivery log', 'Persist attempt evidence before and after POST.'],
            ['Deterministic scheduler', 'Tests fast-forward retry time without sleeping.'],
          ].map(([title, body], index) => (
            <SwimlaneStep key={title} index={index + 1} title={title} body={body} />
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-[#343a40] bg-[#111318] p-5">
        <p className="text-sm font-semibold uppercase text-[#f6c177]">Durable upgrade</p>
        <div className="mt-4 grid gap-3">
          {[
            ['Domain transaction', 'Commit document and outbox row atomically.'],
            ['Outbox worker', 'Claims rows and hands events to the same IEventBus contract.'],
            ['Queue deliverer', 'Retries survive API restarts and deploys.'],
            ['Replay worker', 'Re-emits events without mutating historical rows.'],
          ].map(([title, body], index) => (
            <SwimlaneStep key={title} index={index + 1} title={title} body={body} />
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-[#235943] bg-[#10241a] p-5 lg:col-span-2">
        <p className="text-sm font-semibold uppercase text-[#93e2b7]">What stays stable</p>
        <div className="mt-4 grid gap-3 md:grid-cols-4">
          {['Event schemas', 'Webhook signature', 'Delivery log contract', 'SDK verifier'].map((item) => (
            <div key={item} className="rounded-md border border-[#27694d] bg-black/20 p-3 text-sm text-[#e5fff0]">{item}</div>
          ))}
        </div>
      </div>
    </div>
  );
}

function EventNode({
  phase,
  title,
  body,
  note,
  tone,
}: {
  phase: string;
  title: string;
  body: string;
  note: string;
  tone: 'amber' | 'blue' | 'teal' | 'rose' | 'green' | 'neutral';
}) {
  const toneClasses = {
    amber: 'border-[#5f4b22] bg-[#2a2112] text-[#f6c177]',
    blue: 'border-[#284d63] bg-[#13212b] text-[#9ad8ff]',
    teal: 'border-[#235248] bg-[#10251f] text-[#8bd8bd]',
    rose: 'border-[#603436] bg-[#261719] text-[#f5a3a3]',
    green: 'border-[#235943] bg-[#10241a] text-[#93e2b7]',
    neutral: 'border-[#343a40] bg-[#111318] text-[#d8d1c3]',
  };

  return (
    <div className={`min-h-72 rounded-lg border p-4 ${toneClasses[tone]}`}>
      <span className="flex h-8 w-8 items-center justify-center rounded-md bg-black/25 text-sm font-semibold">{phase}</span>
      <h4 className="mt-4 text-lg font-semibold text-[#fffaf0]">{title}</h4>
      <p className="mt-3 text-sm leading-6 text-[#d8d1c3]">{body}</p>
      <p className="mt-4 rounded-md border border-white/10 bg-black/20 p-2 text-xs leading-5">{note}</p>
    </div>
  );
}

function DeliveryCard({ app, target, attempt }: { app: string; target: string; attempt: string }) {
  return (
    <div className="rounded-md border border-[#27694d] bg-black/20 p-3">
      <p className="text-sm font-semibold text-[#e5fff0]">{app}</p>
      <p className="mt-2 break-words font-mono text-xs leading-5 text-[#93e2b7]">{target}</p>
      <p className="mt-2 text-xs text-[#c8c1b4]">{attempt}</p>
    </div>
  );
}

function RetryBranch({ code, result, detail, tone }: { code: string; result: string; detail: string; tone: 'green' | 'rose' | 'amber' }) {
  const classes = {
    green: 'border-[#27694d] bg-[#10241a] text-[#93e2b7]',
    rose: 'border-[#7a3f43] bg-[#261719] text-[#f5a3a3]',
    amber: 'border-[#6b5426] bg-[#2a2112] text-[#f6c177]',
  };

  return (
    <div className={`rounded-md border p-3 ${classes[tone]}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <span className="font-mono text-sm">{code}</span>
        <span className="text-sm font-semibold text-[#fffaf0]">{result}</span>
      </div>
      <p className="mt-2 text-sm leading-6 text-[#d8d1c3]">{detail}</p>
    </div>
  );
}

function InvariantCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-lg border border-[#343a40] bg-[#111318] p-4">
      <p className="text-xs font-semibold uppercase text-[#8bd8bd]">{label}</p>
      <p className="mt-2 font-mono text-lg text-[#fffaf0]">{value}</p>
      <p className="mt-2 text-sm leading-6 text-[#c8c1b4]">{detail}</p>
    </div>
  );
}

function SwimlaneStep({ index, title, body }: { index: number; title: string; body: string }) {
  return (
    <div className="grid gap-3 rounded-md border border-[#343a40] bg-[#171a1f] p-3 sm:grid-cols-[2.5rem_1fr]">
      <span className="flex h-9 w-9 items-center justify-center rounded-md bg-[#24313a] text-sm font-semibold text-[#7dd3fc]">{index}</span>
      <div>
        <h4 className="text-sm font-semibold text-[#fffaf0]">{title}</h4>
        <p className="mt-1 text-sm leading-6 text-[#c8c1b4]">{body}</p>
      </div>
    </div>
  );
}

function DiagramCallout({ title, body }: { title: string; body: string }) {
  return (
    <div className="mt-4 rounded-lg border border-[#235943] bg-[#10241a] p-4">
      <h4 className="text-sm font-semibold uppercase text-[#93e2b7]">{title}</h4>
      <p className="mt-2 text-sm leading-6 text-[#d8d1c3]">{body}</p>
    </div>
  );
}

function TechChoiceCard({ choice }: { choice: TechChoice }) {
  return (
    <article className="rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
      <h3 className="text-xl font-semibold text-[#fffaf0]">{choice.area}</h3>
      <p className="mt-3 text-sm leading-6 text-[#c8c1b4]">{choice.rationale}</p>
      <div className="mt-5 grid gap-3 md:grid-cols-3">
        <TechColumn title="Use now" tone="green" items={choice.useNow} />
        <TechColumn title="Add if needed" tone="amber" items={choice.addIfNeeded} />
        <TechColumn title="Avoid week one" tone="rose" items={choice.avoidForWeekOne} />
      </div>
    </article>
  );
}

function TechColumn({ title, tone, items }: { title: string; tone: 'green' | 'amber' | 'rose'; items: string[] }) {
  const classes = {
    green: 'border-[#235943] bg-[#10241a] text-[#93e2b7]',
    amber: 'border-[#5f4b22] bg-[#2a2112] text-[#f6c177]',
    rose: 'border-[#603436] bg-[#261719] text-[#f5a3a3]',
  };

  return (
    <div className={`rounded-md border p-3 ${classes[tone]}`}>
      <h4 className="text-sm font-semibold uppercase">{title}</h4>
      <ul className="mt-3 space-y-2">
        {items.map((item) => (
          <li key={item} className="text-sm leading-5 text-[#f6f2ea]">{item}</li>
        ))}
      </ul>
    </div>
  );
}

function FlowDetailPanel({ title, tone, items }: { title: string; tone: 'teal' | 'amber'; items: string[] }) {
  const classes = {
    teal: 'border-[#235248] bg-[#10251f] text-[#8bd8bd]',
    amber: 'border-[#5f4b22] bg-[#2a2112] text-[#f6c177]',
  };

  return (
    <div className={`rounded-lg border p-5 ${classes[tone]}`}>
      <h4 className="text-sm font-semibold uppercase">{title}</h4>
      <ul className="mt-4 space-y-3">
        {items.map((item) => (
          <li key={item} className="text-sm leading-6 text-[#f6f2ea]">{item}</li>
        ))}
      </ul>
    </div>
  );
}

function FlowSignalCard({ title, body, tone }: { title: string; body: string; tone: 'green' | 'rose' }) {
  const classes = {
    green: 'border-[#235943] bg-[#10241a] text-[#93e2b7]',
    rose: 'border-[#603436] bg-[#261719] text-[#f5a3a3]',
  };

  return (
    <div className={`min-h-40 rounded-lg border p-5 ${classes[tone]}`}>
      <h4 className="text-sm font-semibold uppercase">{title}</h4>
      <p className="mt-3 text-sm leading-6 text-[#f6f2ea]">{body}</p>
    </div>
  );
}

function EdgePanel({ title, body }: { title: string; body: string }) {
  return (
    <div className="min-h-56 rounded-lg border border-[#343a40] bg-[#111318] p-5">
      <h4 className="text-sm font-semibold uppercase text-[#7dd3fc]">{title}</h4>
      <p className="mt-4 text-sm leading-6 text-[#d8d1c3]">{body}</p>
    </div>
  );
}

function RangeControl({
  label,
  value,
  min,
  max,
  step,
  display,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block">
      <span className="flex items-center justify-between gap-4 text-sm text-[#d8d1c3]">
        <span>{label}</span>
        <span className="font-mono text-[#fffaf0]">{display}</span>
      </span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className="mt-3 w-full accent-[#0f8f6f]"
      />
    </label>
  );
}

function MetricCard({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="min-h-40 rounded-lg border border-[#343a40] bg-[#1b1f24] p-5">
      <p className="text-sm font-semibold text-[#b8b0a2]">{label}</p>
      <p className="mt-3 text-3xl font-semibold text-[#fffaf0]">{value}</p>
      <p className="mt-4 text-sm leading-6 text-[#c8c1b4]">{detail}</p>
    </div>
  );
}

export { PlugforgeArchitectureLab };
