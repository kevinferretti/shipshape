import { useMemo, useState } from 'react';
import { BrowserLocalStorageTokenStore, ShipClient } from '@ship/sdk/browser';
import type { ShipAuthorizationCodeFlow } from '@ship/sdk/browser';

type RequirementId =
  | 'oauth-app-registration'
  | 'pkce-flow'
  | 'bearer-token-middleware'
  | 'documents-resource'
  | 'api-error-shape'
  | 'scope-registry'
  | 'openapi-spec'
  | 'sdk-smoke'
  | 'regression-suite'
  | 'deployment-proof';

type ProofAreaId =
  | 'public-contract'
  | 'device-cli'
  | 'webhooks'
  | 'sdk-integrations'
  | 'observability'
  | 'agent-citizen';

type LiveCheckKind =
  | 'platform-spec'
  | 'rate-limit-headers'
  | 'device-code'
  | 'issues-list'
  | 'sprints-list'
  | 'webhooks-list'
  | 'webhook-deliveries'
  | 'openapi'
  | 'me'
  | 'documents-list'
  | 'documents-create'
  | 'missing-token'
  | 'invalid-token';

type MvpRequirement = {
  id: RequirementId;
  title: string;
  short: string;
  proof: string;
  demo: string[];
  liveChecks?: LiveCheckKind[];
  scope?: string;
};

type PrdProofArea = {
  id: ProofAreaId;
  eyebrow: string;
  title: string;
  summary: string;
  additions: string[];
  proof: string;
  liveChecks: LiveCheckKind[];
  commands: string[];
};

type LiveResult = {
  ok: boolean;
  title: string;
  detail: string;
  running?: boolean;
  status?: number;
  body?: string;
};

type PkceState = {
  verifier: string;
  challenge: string;
  state: string;
  authorizeUrl: string;
};

type OAuthCallbackParams = {
  code: string;
  state: string;
  error: string;
  errorDescription: string;
};

export const mvpRequirements: MvpRequirement[] = [
  {
    id: 'oauth-app-registration',
    title: 'OAuth app registration',
    short: 'Admin creates an app, receives client_id, and sees the raw client_secret once.',
    proof: 'Create an app in the developer portal. Show the raw secret once, then refresh to prove only the hashed secret remains recoverable in storage.',
    demo: ['Open Developer Portal', 'Create app', 'Reveal one-time secret', 'Refresh and confirm secret is gone'],
    scope: 'admin',
  },
  {
    id: 'pkce-flow',
    title: 'Authorization Code + PKCE',
    short: '/oauth/authorize -> consent -> /oauth/token -> usable access token.',
    proof: 'Run the Playwright flow and a negative token exchange with the wrong code_verifier returning invalid_grant.',
    demo: ['Generate verifier/challenge', 'Open authorize URL', 'Consent', 'Exchange code', 'Run wrong verifier case'],
  },
  {
    id: 'bearer-token-middleware',
    title: 'Bearer token middleware',
    short: 'Every /api/v1/* route rejects missing, invalid, and expired tokens with 401.',
    proof: 'Use live checks for missing and invalid bearer tokens. Use the test transcript for the expired-token distinct error code.',
    demo: ['Run missing-token check', 'Run invalid-token check', 'Show expired-token test output'],
    liveChecks: ['missing-token', 'invalid-token'],
  },
  {
    id: 'documents-resource',
    title: 'Documents resource',
    short: 'GET list, GET by id, and POST exist with declared required scopes.',
    proof: 'Call document list and create using a bearer token. Inspect route metadata for require(scope).',
    demo: ['GET /api/v1/documents', 'POST /api/v1/documents', 'GET created document by id', 'Show required scopes'],
    liveChecks: ['documents-list', 'documents-create'],
    scope: 'documents:read / documents:write',
  },
  {
    id: 'api-error-shape',
    title: 'Consistent ApiError shape',
    short: '{code, message, details?, request_id} is returned on every public failure.',
    proof: 'Run the fitness test and live-check a failure path for code, message, and request_id.',
    demo: ['Trigger public failure', 'Inspect JSON shape', 'Show all-route fitness test'],
    liveChecks: ['missing-token'],
  },
  {
    id: 'scope-registry',
    title: 'ScopeRegistry as data',
    short: 'Insufficient scope returns 403 and names the missing scope explicitly.',
    proof: 'Use a read-only token against a write route and show the missing documents:write scope in the response.',
    demo: ['Use read-only token', 'POST document', 'Inspect 403 body', 'Show registry definition'],
    scope: 'documents:write',
  },
  {
    id: 'openapi-spec',
    title: 'Generated OpenAPI 3.1',
    short: '/api/v1/openapi.json is generated from route metadata, never hand-written.',
    proof: 'Fetch the live spec, confirm OpenAPI 3.1, and show spec validation/unit test output.',
    demo: ['Fetch openapi.json', 'Check 3.1 version', 'Confirm document paths', 'Show schema validation test'],
    liveChecks: ['openapi'],
  },
  {
    id: 'sdk-smoke',
    title: 'Typed SDK skeleton',
    short: 'new ShipClient({ token }).me() returns the typed authenticated user.',
    proof: 'Run the SDK smoke command against the server and show typed me() output.',
    demo: ['Install workspace SDK', 'Create ShipClient', 'Run client.me()', 'Show typed user'],
    liveChecks: ['me'],
  },
  {
    id: 'regression-suite',
    title: 'Regression guardrails',
    short: 'Existing Playwright suite passes and P95, bundle size, query counts stay within +10%.',
    proof: 'Show the main regression run and baseline comparison output.',
    demo: ['Run Playwright regression', 'Show P95 delta', 'Show bundle delta', 'Show query-count delta'],
  },
  {
    id: 'deployment-proof',
    title: 'Public deployment proof',
    short: 'Deployed Ship, published OpenAPI URL, and one pre-registered read-only OAuth app.',
    proof: 'Use the deployment packet fields in this page as the grader handoff.',
    demo: ['Open deployed app', 'Open spec URL', 'Show readonly app credentials', 'Show grader packet'],
  },
];

export const postMvpProofItems = [
  'Clean temp install loads @ship/sdk and the ship CLI',
  'ship login completes Device Authorization Grant and honors slow_down',
  'ship docs create writes through SDK-backed public API routes',
  'ship webhooks tail receives a signed document.created delivery',
  'Delivery replay preserves the original Ship-Idempotency-Key',
];

export const prdProofAreas: PrdProofArea[] = [
  {
    id: 'public-contract',
    eyebrow: 'Contract layer',
    title: 'Public API grew from documents into a platform surface.',
    summary: 'The MVP proved /api/v1/documents. The PRD layer adds issues, sprints, webhooks, route inventory tests, generated OpenAPI metadata, and SDK parity checks over the whole authenticated surface.',
    additions: [
      'issues and sprints resource clients with cursor pagination',
      'route registry asserts scopes, OpenAPI entries, and pagination flags',
      'SDK route map is fitness-tested against generated OpenAPI',
      'public/internal route boundary test blocks imports from legacy handlers',
    ],
    proof: 'Fetch the live spec, verify the new resource families, then run the route inventory and SDK parity tests in the command rail.',
    liveChecks: ['platform-spec', 'issues-list', 'sprints-list', 'documents-list'],
    commands: [
      'pnpm --filter @ship/api test -- src/routes/v1/public-route-inventory.test.ts',
      'pnpm --filter @ship/api test -- src/routes/v1/sdk-spec-parity.test.ts',
      'pnpm plugforge:openapi:check',
    ],
  },
  {
    id: 'device-cli',
    eyebrow: 'OAuth for terminals',
    title: 'Device Authorization Grant turns the CLI into the must-ship integration.',
    summary: 'The browser PKCE flow remains useful, but the final PRD story is terminal-first: ship login prints a user code, polls /oauth/token, handles slow_down, and stores tokens for subsequent SDK calls.',
    additions: [
      '/oauth/device/code and /oauth/device/verify endpoints',
      'public clients can complete device login without a client secret',
      'CLI token store powers ship docs and ship webhooks commands',
      'TTFE drill proves slow_down before approving the user code',
    ],
    proof: 'Use the live device-code probe with a public client id, then run the TTFE drill for the full approval and polling loop.',
    liveChecks: ['device-code', 'me'],
    commands: [
      'SHIP_CLIENT_ID=<public_client_id> ship login --base-url https://ship.demos.kevinferretti.com --scope "documents:read documents:write webhooks:manage"',
      'pnpm drill ttfe',
      'pnpm --filter @ship/cli test -- src/__tests__/login.test.ts',
    ],
  },
  {
    id: 'webhooks',
    eyebrow: 'Event delivery',
    title: 'Signed webhooks now have retries, DLQ visibility, and replay.',
    summary: 'The PRD webhook layer adds per-app subscriptions, Stripe-style HMAC signatures, attempt logs, retry scheduling, DLQ states, signing-secret rotation, and replay with the original idempotency key.',
    additions: [
      'webhooks:manage public API for subscriptions and delivery logs',
      'Ship-Signature t=...,v1=... signing plus SDK verification helper',
      'retry schedule: 1s, 4s, 16s, 1m, 5m, 30m',
      'delivery replay preserves subscriber dedupe metadata',
    ],
    proof: 'List subscriptions/deliveries through the live public API, then use the TTFE and replay drills to prove a real listener receives and verifies a signed delivery.',
    liveChecks: ['webhooks-list', 'webhook-deliveries'],
    commands: [
      'ship webhooks tail --base-url https://ship.demos.kevinferretti.com --once',
      'pnpm drill webhook-replay-idempotency',
      'pnpm --filter @ship/api test -- src/routes/v1/public-webhooks.test.ts',
      'pnpm --filter @ship/sdk test -- src/__tests__/webhooks.test.ts',
    ],
  },
  {
    id: 'sdk-integrations',
    eyebrow: 'Developer experience',
    title: '@ship/sdk is the integration boundary, not a convenience wrapper.',
    summary: 'The SDK now exposes resource-segregated clients, OAuth helpers, async cursor iterators, typed error classes, and webhook verification. The CLI, Slack example, GitHub example, and agent read/action paths consume it.',
    additions: [
      'ShipClient.documents, issues, sprints, webhooks, and agent clients',
      'authorizationCodeFlow(), deviceLogin(), and token stores',
      'async iterators hide cursor mechanics from consumers',
      'typed SDK errors map ApiError into auth, rate_limit, not_found, validation, and server kinds',
    ],
    proof: 'Run browser-safe SDK checks here, then run CLI and example integration tests to prove external packages only import @ship/sdk.',
    liveChecks: ['me', 'documents-list', 'documents-create', 'issues-list'],
    commands: [
      'pnpm --filter @ship/cli test',
      'pnpm --filter @ship/plugforge-examples test',
      'pnpm sdk:external-smoke',
      'pnpm sdk:footprint',
    ],
  },
  {
    id: 'observability',
    eyebrow: 'Production guardrails',
    title: 'Public traffic now carries rate-limit and audit evidence.',
    summary: 'Public API requests are rate-limited per token/app, return standard and legacy rate-limit headers, emit Retry-After on 429, and write public audit rows for success, failure, and throttled paths.',
    additions: [
      'X-RateLimit-* and RateLimit-* headers on public responses',
      'per-token and per-app token-bucket enforcement',
      'public audit trail records app, token, user, route, status, latency, and scope',
      'developer portal surfaces webhook delivery logs and replay actions',
    ],
    proof: 'The live rate-header probe confirms deployed headers; the observability test proves 429 and audit persistence paths.',
    liveChecks: ['rate-limit-headers', 'missing-token', 'invalid-token'],
    commands: [
      'pnpm --filter @ship/api test -- src/routes/v1/public-observability.test.ts',
      'pnpm --filter @ship/api test -- src/routes/v1/public-errors.test.ts',
      'pnpm --filter @ship/api test -- src/routes/developer-webhooks.test.ts',
    ],
  },
  {
    id: 'agent-citizen',
    eyebrow: 'Architecture payoff',
    title: 'The agent path goes through OAuth, SDK, public API, and audit.',
    summary: 'The final arc moves privileged internal reads/actions behind public API clients so first-party automation uses the same scopes, limits, and audit trail as external developers.',
    additions: [
      'FleetGraph read context is available through SDK-backed public API paths',
      'approved actions can execute through OAuth and ShipClient',
      'feature-flagged path preserves existing behavior while proving the platform route',
      'audit rows make the agent visible as a platform citizen',
    ],
    proof: 'Run the FleetGraph public API action tests and show audit rows for OAuth-authenticated agent calls.',
    liveChecks: ['platform-spec', 'rate-limit-headers'],
    commands: [
      'pnpm --filter @ship/api test -- src/routes/v1/fleetgraph-public-api-actions.test.ts',
      'pnpm --filter @ship/api test -- src/services/fleetgraph-public-api-read-path.test.ts',
      'pnpm --filter @ship/api test -- src/services/fleetgraph-actions.test.ts',
    ],
  },
];

const requirementIndex = new Map(mvpRequirements.map((requirement, index) => [requirement.id, index + 1]));
const proofAreaIndex = new Map(prdProofAreas.map((area, index) => [area.id, index + 1]));
const liveCheckOrder: LiveCheckKind[] = [
  'platform-spec',
  'rate-limit-headers',
  'device-code',
  'webhooks-list',
  'webhook-deliveries',
  'issues-list',
  'sprints-list',
  'documents-list',
  'documents-create',
  'me',
];
const DEFAULT_SHIP_APP_URL = import.meta.env.VITE_SHIP_BASE_URL || 'https://ship.demos.kevinferretti.com';
const DEFAULT_SHIP_API_BASE_URL = import.meta.env.VITE_SHIP_API_BASE_URL || '/ship';
const CONFIGURED_MVP_REDIRECT_URI = import.meta.env.VITE_MVP_REDIRECT_URI;
const DEFAULT_MVP_REDIRECT_URI = CONFIGURED_MVP_REDIRECT_URI || 'https://ship-mvp.demos.kevinferretti.com/';
const STORAGE_PREFIX = 'ship-mvp';
const REDIRECT_URI_KEY = `${STORAGE_PREFIX}:redirect-uri`;
const SHIP_APP_URL_KEY = `${STORAGE_PREFIX}:ship-app-url`;
const SHIP_API_BASE_URL_KEY = `${STORAGE_PREFIX}:ship-api-base-url`;
const ACCESS_TOKEN_KEY = `${STORAGE_PREFIX}:token`;
const SDK_TOKEN_STORE_KEY = `${STORAGE_PREFIX}:sdk-token-set`;
const CLIENT_ID_KEY = `${STORAGE_PREFIX}:client-id`;
const PKCE_FLOW_KEY = `${STORAGE_PREFIX}:pkce-flow`;
const PKCE_STATE_KEY = `${STORAGE_PREFIX}:pkce-state`;

function getDefaultRedirectUri() {
  if (typeof window === 'undefined') return DEFAULT_MVP_REDIRECT_URI;
  if (CONFIGURED_MVP_REDIRECT_URI) return CONFIGURED_MVP_REDIRECT_URI;
  return new URL('/', window.location.origin).toString();
}

function getStoredValue(key: string, fallback: string) {
  if (typeof window === 'undefined') return fallback;
  return window.localStorage.getItem(key) ?? fallback;
}

function getInitialRedirectUri() {
  if (typeof window === 'undefined') return getDefaultRedirectUri();
  const stored = window.localStorage.getItem(REDIRECT_URI_KEY);
  if (!stored || stored.endsWith('/oauth/callback') || stored.endsWith('/plugforge/mvp')) return getDefaultRedirectUri();
  return stored;
}

function joinUrl(baseUrl: string, path: string) {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (baseUrl.startsWith('/')) {
    return `${baseUrl.replace(/\/+$/, '')}${normalizedPath}`;
  }
  return new URL(normalizedPath, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).toString();
}

function getSdkBaseUrl(baseUrl: string) {
  if (typeof window === 'undefined' || !baseUrl.startsWith('/')) return baseUrl;
  return new URL(baseUrl, window.location.origin).toString();
}

function getBrowserTokenStore() {
  return new BrowserLocalStorageTokenStore(SDK_TOKEN_STORE_KEY);
}

async function readStoredAccessToken() {
  const tokenSet = await getBrowserTokenStore().load();
  return tokenSet?.accessToken ?? '';
}

function getOAuthCallbackParams(): OAuthCallbackParams {
  if (typeof window === 'undefined') {
    return { code: '', state: '', error: '', errorDescription: '' };
  }
  const params = new URLSearchParams(window.location.search);
  return {
    code: params.get('code') ?? '',
    state: params.get('state') ?? '',
    error: params.get('error') ?? '',
    errorDescription: params.get('error_description') ?? '',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function compactJson(value: unknown) {
  try {
    return JSON.stringify(value, null, 2).slice(0, 900);
  } catch {
    return String(value).slice(0, 900);
  }
}

function describeError(error: unknown) {
  if (!isRecord(error)) {
    return error instanceof Error ? error.message : 'Unknown request failure';
  }

  const parts = [
    error instanceof Error ? error.message : typeof error.message === 'string' ? error.message : 'Request failed',
    typeof error.kind === 'string' ? `kind=${error.kind}` : '',
    typeof error.code === 'string' ? `code=${error.code}` : '',
    typeof error.status === 'number' ? `status=${error.status}` : '',
    typeof error.requestId === 'string' ? `request_id=${error.requestId}` : '',
  ].filter(Boolean);

  return parts.join(' ');
}

function parseSavedPkceFlow(value: string): PkceState | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<PkceState>;
    if (
      typeof parsed.verifier === 'string'
      && typeof parsed.challenge === 'string'
      && typeof parsed.state === 'string'
      && typeof parsed.authorizeUrl === 'string'
    ) {
      return parsed as PkceState;
    }
  } catch {
    return null;
  }
  return null;
}

function hasApiErrorShape(value: unknown) {
  if (!isRecord(value)) return false;
  return (
    typeof value.code === 'string'
    && typeof value.message === 'string'
    && typeof value.request_id === 'string'
  );
}

export function App() {
  const [activeProofAreaId, setActiveProofAreaId] = useState<ProofAreaId>('public-contract');
  const [shipAppUrl, setShipAppUrl] = useState(() => getStoredValue(SHIP_APP_URL_KEY, DEFAULT_SHIP_APP_URL));
  const [shipApiBaseUrl, setShipApiBaseUrl] = useState(() => getStoredValue(SHIP_API_BASE_URL_KEY, DEFAULT_SHIP_API_BASE_URL));
  const [accessToken, setAccessToken] = useState(() => getStoredValue(ACCESS_TOKEN_KEY, ''));
  const [clientId, setClientId] = useState(() => getStoredValue(CLIENT_ID_KEY, ''));
  const [redirectUri, setRedirectUri] = useState(getInitialRedirectUri);
  const [requestedScopes, setRequestedScopes] = useState('documents:read documents:write issues:read sprints:read webhooks:manage');
  const [documentTitle, setDocumentTitle] = useState('PRD proof document');
  const [liveResults, setLiveResults] = useState<Record<string, LiveResult>>({});
  const [pkce, setPkce] = useState<PkceState | null>(null);
  const [pkceFlow, setPkceFlow] = useState<ShipAuthorizationCodeFlow | null>(null);
  const [pkceError, setPkceError] = useState<string | null>(null);
  const [oauthCallback, setOauthCallback] = useState(getOAuthCallbackParams);
  const [tokenExchangeResult, setTokenExchangeResult] = useState<LiveResult | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [deploymentPacket, setDeploymentPacket] = useState({
    appUrl: getStoredValue(`${STORAGE_PREFIX}:app-url`, getDefaultRedirectUri()),
    specUrl: getStoredValue(`${STORAGE_PREFIX}:spec-url`, joinUrl(DEFAULT_SHIP_API_BASE_URL, '/api/v1/openapi.json')),
    readonlyApp: getStoredValue(`${STORAGE_PREFIX}:readonly-app`, ''),
    regressionRun: getStoredValue(`${STORAGE_PREFIX}:regression-run`, ''),
  });

  const activeProofArea = prdProofAreas.find((area) => area.id === activeProofAreaId) ?? prdProofAreas[0];
  const completedLiveChecks = useMemo(
    () => Object.values(liveResults).filter((result) => result.ok).length,
    [liveResults]
  );
  const proofCommands = useMemo(() => [
    'pnpm drill ttfe',
    'pnpm drill oauth-refresh-rotation',
    'pnpm drill webhook-replay-idempotency',
    'pnpm --filter @ship/api test -- src/routes/v1/public-route-inventory.test.ts',
    'pnpm --filter @ship/api test -- src/routes/v1/sdk-spec-parity.test.ts',
    'pnpm --filter @ship/api test -- src/routes/v1/public-webhooks.test.ts',
  ], []);

  function persistField(key: string, value: string) {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(key, value);
    }
  }

  function setPacketValue(key: keyof typeof deploymentPacket, value: string) {
    setDeploymentPacket((current) => ({ ...current, [key]: value }));
    persistField(`${STORAGE_PREFIX}:${key.replace(/[A-Z]/g, (match) => `-${match.toLowerCase()}`)}`, value);
  }

  function makeApiUrl(path: string) {
    return joinUrl(shipApiBaseUrl, path);
  }

  function makeShipUrl(path: string) {
    return joinUrl(shipAppUrl, path);
  }

  function makeShipClient(token = accessToken) {
    return new ShipClient({
      baseUrl: getSdkBaseUrl(shipApiBaseUrl),
      token,
    });
  }

  async function copyText(label: string, value: string) {
    if (!value) return;
    await navigator.clipboard?.writeText(value);
    setCopied(label);
    window.setTimeout(() => setCopied(null), 1600);
  }

  async function generatePkce() {
    try {
      setPkceError(null);
      setTokenExchangeResult(null);
      const flow = await ShipClient.authorizationCodeFlow({
        baseUrl: getSdkBaseUrl(shipApiBaseUrl),
        clientId: clientId || 'ship_oac_replace_me',
        redirectUri,
        scope: requestedScopes.trim().split(/\s+/).filter(Boolean),
        state: `mvp-demo-${Date.now()}`,
        tokenStore: getBrowserTokenStore(),
      });
      const authorizeUrl = new URL(flow.authorizationUrl);
      const shipAuthorizeUrl = new URL(makeShipUrl('/oauth/authorize'));
      shipAuthorizeUrl.search = authorizeUrl.search;
      persistField(PKCE_FLOW_KEY, JSON.stringify({
        verifier: flow.codeVerifier,
        challenge: flow.codeChallenge,
        state: flow.state,
        authorizeUrl: shipAuthorizeUrl.toString(),
      }));
      persistField(PKCE_STATE_KEY, flow.state);
      persistField(REDIRECT_URI_KEY, redirectUri);
      setPkceFlow(flow);
      setPkce({
        verifier: flow.codeVerifier,
        challenge: flow.codeChallenge,
        state: flow.state,
        authorizeUrl: shipAuthorizeUrl.toString(),
      });
    } catch (error) {
      setPkce(null);
      setPkceFlow(null);
      setPkceError(error instanceof Error ? error.message : 'Failed to generate PKCE verifier and challenge.');
    }
  }

  async function exchangeCallbackCode() {
    setTokenExchangeResult({
      ok: false,
      title: 'Exchanging code...',
      detail: 'Calling ShipClient.authorizationCodeFlow().exchange() with the saved PKCE verifier.',
    });

    const code = oauthCallback.code;
    const savedFlow = getStoredValue(PKCE_FLOW_KEY, '');
    const savedPkce = parseSavedPkceFlow(savedFlow);
    const verifier = pkce?.verifier || savedPkce?.verifier || '';
    const expectedState = getStoredValue(PKCE_STATE_KEY, '');

    if (!code || !clientId || !redirectUri || !verifier) {
      setTokenExchangeResult({
        ok: false,
        title: 'Missing OAuth exchange input',
        detail: 'Expected code, client_id, redirect_uri, and saved code_verifier.',
      });
      return;
    }

    if (expectedState && expectedState !== oauthCallback.state) {
      setTokenExchangeResult({
        ok: false,
        title: 'State mismatch',
        detail: 'The callback state is missing or does not match the state generated with this PKCE verifier.',
      });
      return;
    }

    try {
      const flow = pkceFlow ?? await ShipClient.authorizationCodeFlow({
        baseUrl: getSdkBaseUrl(shipApiBaseUrl),
        clientId,
        redirectUri,
        scope: requestedScopes.trim().split(/\s+/).filter(Boolean),
        state: expectedState || oauthCallback.state,
        codeVerifier: verifier,
        tokenStore: getBrowserTokenStore(),
      });
      const client = await flow.exchange(code);
      const token = await readStoredAccessToken();
      const me = await client.me();
      setAccessToken(token);
      persistField(ACCESS_TOKEN_KEY, token);

      setTokenExchangeResult({
        ok: Boolean(token),
        title: 'Access token captured by SDK',
        detail: 'The browser SDK saved the token set and used ShipClient.me() with the returned bearer token.',
        body: compactJson(me),
      });
    } catch (error) {
      setTokenExchangeResult({
        ok: false,
        title: 'SDK token exchange failed',
        detail: error instanceof Error ? error.message : 'Unknown SDK token exchange failure',
      });
    }
  }

  function useThisPageAsRedirectUri() {
    const value = getDefaultRedirectUri();
    setRedirectUri(value);
    persistField(REDIRECT_URI_KEY, value);
  }

  function clearOAuthCallback() {
    setOauthCallback({ code: '', state: '', error: '', errorDescription: '' });
    setTokenExchangeResult(null);
    if (typeof window !== 'undefined') {
      window.history.replaceState(null, '', new URL('/', window.location.origin).toString());
    }
  }

  async function runLiveCheck(kind: LiveCheckKind) {
    setLiveResults((current) => ({
      ...current,
      [kind]: { ok: false, running: true, title: 'Running...', detail: 'Waiting for response from the running Ship server.' },
    }));

    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (kind !== 'missing-token' && accessToken) {
        headers.Authorization = `Bearer ${accessToken}`;
      }
      if (kind === 'invalid-token') {
        headers.Authorization = 'Bearer ship_invalid_demo_token';
      }

      let response: Response;
      if (kind === 'platform-spec' || kind === 'openapi') {
        response = await fetch(makeApiUrl('/api/v1/openapi.json'), { headers: { Accept: 'application/json' } });
      } else if (kind === 'rate-limit-headers') {
        response = await fetch(makeApiUrl('/api/v1/openapi.json'), { headers: { Accept: 'application/json' } });
        const body = await response.json();
        setLiveResults((current) => ({ ...current, [kind]: evaluateRateLimitHeaders(response, body) }));
        return;
      } else if (kind === 'device-code') {
        if (!clientId.trim()) {
          setLiveResults((current) => ({
            ...current,
            [kind]: {
              ok: false,
              title: 'Client ID required',
              detail: 'Paste a public OAuth client_id that requests the selected scopes, then run the device-code probe.',
            },
          }));
          return;
        }
        response = await fetch(makeApiUrl('/oauth/device/code'), {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: clientId.trim(),
            scope: requestedScopes.trim(),
          }),
        });
      } else if (kind === 'me') {
        const body = await makeShipClient().me();
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'issues-list') {
        const body = await makeShipClient().issues.list({ limit: 5 });
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'sprints-list') {
        const body = await makeShipClient().sprints.list({ limit: 5 });
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'webhooks-list') {
        const body = await makeShipClient().webhooks.list({ limit: 5 });
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'webhook-deliveries') {
        const body = await makeShipClient().webhooks.listDeliveries({ limit: 5 });
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'documents-create') {
        const body = await makeShipClient().documents.create({ title: documentTitle });
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else if (kind === 'documents-list') {
        const body = await makeShipClient().documents.list();
        setLiveResults((current) => ({ ...current, [kind]: evaluateSdkResult(kind, body) }));
        return;
      } else {
        response = await fetch(makeApiUrl('/api/v1/documents'), { headers });
      }

      const contentType = response.headers.get('content-type') ?? '';
      const body = contentType.includes('application/json') ? await response.json() : await response.text();
      const result = evaluateResult(kind, response, body);
      setLiveResults((current) => ({ ...current, [kind]: result }));
    } catch (error) {
      setLiveResults((current) => ({
        ...current,
        [kind]: {
          ok: false,
          title: 'Request failed',
          detail: describeError(error),
        },
      }));
    }
  }

  function evaluateResult(kind: LiveCheckKind, response: Response, body: unknown): LiveResult {
    if (kind === 'platform-spec' || kind === 'openapi') {
      const openapi = isRecord(body) ? body.openapi : undefined;
      const paths = isRecord(body) && isRecord(body.paths) ? body.paths : {};
      const pathNames = Object.keys(paths);
      const hasDocuments = pathNames.some((path) => path.includes('/documents'));
      const hasIssues = pathNames.some((path) => path.includes('/issues'));
      const hasSprints = pathNames.some((path) => path.includes('/sprints'));
      const hasWebhooks = pathNames.some((path) => path.includes('/webhooks'));
      const serialized = JSON.stringify(body);
      const hasScopeMetadata = serialized.includes('x-required-scope') || serialized.includes('x-required-scopes');
      const hasPaginationMetadata = serialized.includes('x-paginated');
      const ok = response.ok
        && typeof openapi === 'string'
        && openapi.startsWith('3.1')
        && hasDocuments
        && hasIssues
        && hasSprints
        && hasWebhooks
        && hasScopeMetadata
        && hasPaginationMetadata;
      return {
        ok,
        status: response.status,
        title: ok ? 'Full PRD OpenAPI contract is live' : 'OpenAPI contract needs attention',
        detail: ok
          ? 'Spec includes documents, issues, sprints, webhooks, required-scope metadata, and pagination metadata.'
          : 'Expected OpenAPI 3.1 with documents, issues, sprints, webhooks, x-required-scope, and x-paginated metadata.',
        body: compactJson(body),
      };
    }

    if (kind === 'device-code') {
      const ok = response.ok
        && isRecord(body)
        && typeof body.device_code === 'string'
        && typeof body.user_code === 'string'
        && typeof body.verification_uri === 'string'
        && typeof body.interval === 'number';
      return {
        ok,
        status: response.status,
        title: ok ? 'Device code issued' : 'Device code check needs attention',
        detail: ok
          ? 'Ship returned a device_code, user_code, verification URI, expiry, and poll interval for CLI login.'
          : 'Expected /oauth/device/code to accept this public client and requested scopes.',
        body: compactJson(body),
      };
    }

    if (kind === 'missing-token' || kind === 'invalid-token') {
      const ok = response.status === 401 && hasApiErrorShape(body);
      return {
        ok,
        status: response.status,
        title: ok ? '401 ApiError verified' : '401 ApiError not verified',
        detail: ok ? 'Failure body includes code, message, and request_id.' : 'Expected HTTP 401 and the public ApiError shape.',
        body: compactJson(body),
      };
    }

    if (kind === 'documents-list') {
      const data = isRecord(body) ? body.data : undefined;
      const hasCursorEnvelope = isRecord(body) && 'next_cursor' in body;
      const ok = response.ok && Array.isArray(data) && hasCursorEnvelope;
      return {
        ok,
        status: response.status,
        title: ok ? 'Document list contract verified' : 'Document list check needs attention',
        detail: ok ? 'Response has { data, next_cursor } pagination envelope.' : 'Expected a successful cursor-paginated list response.',
        body: compactJson(body),
      };
    }

    if (kind === 'documents-create') {
      const ok = response.ok && isRecord(body);
      return {
        ok,
        status: response.status,
        title: ok ? 'Document create returned JSON' : 'Document create check needs attention',
        detail: ok ? 'POST completed. Use the response id for the GET-by-id demo.' : 'Expected POST /api/v1/documents to succeed with documents:write.',
        body: compactJson(body),
      };
    }

    const ok = response.ok && isRecord(body);
    return {
      ok,
      status: response.status,
      title: ok ? 'Authenticated user returned' : 'SDK/me check needs attention',
      detail: ok ? 'The server returned an authenticated JSON payload suitable for ShipClient.me().' : 'Expected /api/v1/me to return the typed authenticated user.',
      body: compactJson(body),
    };
  }

  function evaluateSdkResult(kind: LiveCheckKind, body: unknown): LiveResult {
    if (
      kind === 'documents-list'
      || kind === 'issues-list'
      || kind === 'sprints-list'
      || kind === 'webhooks-list'
      || kind === 'webhook-deliveries'
    ) {
      const data = isRecord(body) ? body.data : undefined;
      const ok = Array.isArray(data) && isRecord(body) && 'next_cursor' in body;
      const resource = {
        'documents-list': 'documents',
        'issues-list': 'issues',
        'sprints-list': 'sprints',
        'webhooks-list': 'webhook subscriptions',
        'webhook-deliveries': 'webhook deliveries',
      }[kind];
      return {
        ok,
        title: ok ? `SDK ${resource} list verified` : `SDK ${resource} list needs attention`,
        detail: ok
          ? `ShipClient returned a cursor-paginated ${resource} response with { data, next_cursor }.`
          : `Expected the SDK ${resource} client to return a cursor-paginated list response.`,
        body: compactJson(body),
      };
    }

    if (kind === 'documents-create') {
      const ok = isRecord(body) && typeof body.id === 'string';
      return {
        ok,
        title: ok ? 'SDK document create verified' : 'SDK document create needs attention',
        detail: ok ? 'ShipClient.documents.create() created a document through the public API.' : 'Expected the SDK document client to return the created document.',
        body: compactJson(body),
      };
    }

    const ok = isRecord(body);
    return {
      ok,
      title: ok ? 'SDK authenticated user returned' : 'SDK/me check needs attention',
      detail: ok ? 'ShipClient.me() returned the typed authenticated user.' : 'Expected ShipClient.me() to return an authenticated user payload.',
      body: compactJson(body),
    };
  }

  function evaluateRateLimitHeaders(response: Response, body: unknown): LiveResult {
    const requiredHeaders = [
      'x-ratelimit-limit',
      'x-ratelimit-remaining',
      'x-ratelimit-reset',
      'ratelimit-limit',
      'ratelimit-remaining',
      'ratelimit-reset',
      'ratelimit-policy',
    ];
    const present = requiredHeaders.filter((header) => Boolean(response.headers.get(header)));
    const ok = response.ok && present.length === requiredHeaders.length;

    return {
      ok,
      status: response.status,
      title: ok ? 'Rate-limit headers verified' : 'Rate-limit headers missing',
      detail: ok
        ? 'Public metadata response includes standard and legacy rate-limit headers from the real Ship API.'
        : `Expected all public rate-limit headers. Present: ${present.join(', ') || 'none'}.`,
      body: compactJson({
        headers: Object.fromEntries(requiredHeaders.map((header) => [header, response.headers.get(header)])),
        sample: isRecord(body) ? { openapi: body.openapi, title: isRecord(body.info) ? body.info.title : undefined } : body,
      }),
    };
  }

  return (
    <main
      className="h-screen overflow-y-auto bg-[#f4f6f1] text-[#172033]"
      style={{
        fontFamily: '"Plus Jakarta Sans", "Geist", ui-sans-serif, system-ui, sans-serif',
        colorScheme: 'light',
      }}
    >
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-[1500px] flex-col px-4 py-5 sm:px-6 lg:px-10">
        <nav className="mx-auto flex w-full max-w-6xl flex-wrap items-center justify-between gap-3 rounded-lg border border-[#dbe3ec] bg-white/95 px-3 py-3 shadow-[0_18px_60px_rgba(23,32,51,0.08)]">
          <a href="#top" className="flex items-center gap-3 rounded-md text-[#172033]">
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-[#172033] text-xs font-extrabold text-white">SP</span>
            <span className="text-base font-extrabold">Ship PRD</span>
          </a>
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
            <a className="rounded-full bg-[#172033] px-3 py-2 text-white" href="#prd-proof">PRD proof</a>
            <a className="rounded-full bg-[#eef3f8] px-3 py-2 text-[#536174]" href="#live-checks">Live probes</a>
            <a className="rounded-full bg-[#eef3f8] px-3 py-2 text-[#536174]" href="#final-drill">Final drill</a>
            <a className="rounded-full bg-[#fff2d9] px-3 py-2 text-[#915a00]" href="#mvp-baseline">MVP baseline</a>
          </div>
        </nav>

        <section id="top" className="grid gap-5 py-8 lg:grid-cols-[1.08fr_0.92fr] lg:py-12">
          <div className="rounded-lg border border-[#dbe3ec] bg-white p-6 shadow-[0_22px_70px_rgba(23,32,51,0.08)] sm:p-8 lg:p-10">
            <p className="inline-flex rounded-full border border-[#cbd8ff] bg-[#eef4ff] px-3 py-1 text-[10px] font-extrabold uppercase tracking-[0.18em] text-[#2c47c8]">
              Full PRD delta
            </p>
            <h1 className="mt-5 max-w-3xl text-4xl font-extrabold leading-[1.02] tracking-normal text-[#172033] sm:text-5xl lg:text-6xl">
              Demo Ship becoming a developer platform.
            </h1>
            <p className="mt-5 max-w-2xl text-base font-medium leading-7 text-[#536174]">
              The MVP proved OAuth, bearer auth, documents, OpenAPI, and the first SDK smoke.
              This version focuses on what was added on top: device login, webhooks, SDK parity, public API breadth,
              rate-limit/audit guardrails, reference integrations, and the TTFE drill.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <a className="group inline-flex items-center gap-3 rounded-md bg-[#172033] px-5 py-3 text-sm font-extrabold text-white transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] active:scale-[0.98]" href="#prd-proof">
                Start PRD proof
                <span className="flex h-7 w-7 items-center justify-center rounded-md bg-white text-[#172033] transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] group-hover:translate-x-1">{'>'}</span>
              </a>
              <a className="inline-flex items-center rounded-md border border-[#dbe3ec] bg-white px-5 py-3 text-sm font-extrabold text-[#172033]" href={makeShipUrl('/developer')}>
                Open developer portal
              </a>
            </div>
          </div>

          <section className="rounded-lg border border-[#293548] bg-[#121926] p-5 text-white shadow-[0_24px_80px_rgba(18,25,38,0.24)] sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#8ab4ff]">Final proof run</p>
                <h2 className="mt-2 text-2xl font-extrabold">No private shortcuts</h2>
              </div>
              <span className="rounded-full bg-[#10a371] px-3 py-1 text-xs font-extrabold text-white">{prdProofAreas.length} proof areas</span>
            </div>
            <div className="mt-5 overflow-hidden rounded-lg border border-[#2b3548] bg-[#0d1320]">
              <div className="flex min-h-10 items-center gap-2 border-b border-[#2b3548] bg-[#151d2b] px-4">
                <span className="h-2.5 w-2.5 rounded-full bg-[#ff5c7a]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#ffb020]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#0e9f6e]" />
                <span className="ml-2 font-mono text-xs text-[#91a0b8]">prd-proof.sh</span>
              </div>
              <pre className="whitespace-pre-wrap p-5 font-mono text-xs leading-6 text-[#d7dee9] sm:text-sm">
                {proofCommands.map((command) => `$ ${command}`).join('\n')}
                {'\nPASS only when OAuth, SDK, webhooks, replay, and route fitness all agree'}
              </pre>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              {[
                ['live checks', `${completedLiveChecks}`],
                ['proof areas', `${prdProofAreas.length}`],
                ['ttfe target', '< 60s CI'],
                ['domain', 'ship-mvp'],
              ].map(([label, value]) => (
                <div key={label} className="rounded-lg border border-[#2b3548] bg-[#1a2435] p-3">
                  <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-[#91a0b8]">{label}</p>
                  <p className="mt-2 break-words text-base font-extrabold text-white sm:text-lg">{value}</p>
                </div>
              ))}
            </div>
          </section>
        </section>

        <section id="prd-proof" className="grid gap-5 lg:grid-cols-[minmax(20rem,24rem)_minmax(0,1fr)]">
          <aside className="min-w-0 rounded-lg border border-[#dbe3ec] bg-white p-4 shadow-[0_18px_60px_rgba(23,32,51,0.06)]">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#4353ff]">Post-MVP</p>
                <h2 className="mt-1 text-xl font-extrabold">PRD proof areas</h2>
              </div>
              <span className="rounded-full bg-[#eef4ff] px-3 py-1 text-xs font-extrabold text-[#2c47c8]">
                {prdProofAreas.length} areas
              </span>
            </div>
            <div className="mt-4 grid gap-2">
              {prdProofAreas.map((area) => {
                const active = area.id === activeProofArea.id;
                return (
                  <button
                    key={area.id}
                    type="button"
                    onClick={() => setActiveProofAreaId(area.id)}
                    aria-pressed={active}
                    className={`min-h-[4.25rem] rounded-md border px-3 py-2 text-left transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                      active
                        ? 'border-[#4353ff] bg-[#eef4ff] text-[#172033] shadow-[0_14px_34px_rgba(67,83,255,0.12)]'
                        : 'border-[#e2e8f0] bg-[#fafbfc] text-[#536174] hover:border-[#cbd8ff] hover:bg-white'
                    }`}
                  >
                    <span className="flex items-center gap-3">
                      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-xs font-extrabold ${active ? 'bg-[#4353ff] text-white' : 'bg-[#e9eef5] text-[#536174]'}`}>
                        {proofAreaIndex.get(area.id)}
                      </span>
                      <span>
                        <span className="block text-sm font-extrabold text-[#172033]">{area.eyebrow}</span>
                        <span className="mt-1 block text-xs leading-5">{area.title}</span>
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>

          <div className="grid min-w-0 gap-5">
            <section className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#0e9f6e]">{activeProofArea.eyebrow}</p>
                  <h2 className="mt-2 text-3xl font-extrabold text-[#172033]">{activeProofArea.title}</h2>
                  <p className="mt-3 max-w-3xl text-sm font-medium leading-6 text-[#536174]">{activeProofArea.summary}</p>
                </div>
                <span className="rounded-full border border-[#cbd8ff] bg-[#eef4ff] px-3 py-1 font-mono text-xs font-bold text-[#2c47c8]">
                  PRD delta
                </span>
              </div>

              <div className="mt-6 grid gap-3 md:grid-cols-2">
                {activeProofArea.additions.map((addition, index) => (
                  <div key={addition} className="rounded-md border border-[#e2e8f0] bg-[#fafbfc] p-4">
                    <p className="text-xs font-extrabold text-[#4353ff]">Added {index + 1}</p>
                    <p className="mt-2 text-sm font-bold leading-5 text-[#172033]">{addition}</p>
                  </div>
                ))}
              </div>

              <div className="mt-6 rounded-md border border-[#dbe3ec] bg-[#fafbfc] p-4">
                <p className="text-sm font-extrabold text-[#172033]">How to prove it</p>
                <p className="mt-2 text-sm font-medium leading-6 text-[#536174]">{activeProofArea.proof}</p>
                <div className="mt-4 grid gap-2">
                  {activeProofArea.commands.map((command) => (
                    <CopyRow key={command} label="$" value={command} copied={copied} onCopy={copyText} />
                  ))}
                </div>
              </div>

              <div className="mt-6 flex flex-wrap gap-2">
                {activeProofArea.liveChecks.map((kind) => (
                  <LiveCheckButton
                    key={kind}
                    kind={kind}
                    result={liveResults[kind]}
                    onClick={() => runLiveCheck(kind)}
                    variant="dark"
                  />
                ))}
              </div>
            </section>

            <section id="live-checks" className="grid min-w-0 gap-5 xl:grid-cols-[minmax(22rem,0.76fr)_minmax(0,1.24fr)]">
              <div className="min-w-0 rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
                <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#ff5c7a]">Live server</p>
                <h2 className="mt-2 text-xl font-extrabold">Configuration</h2>
                <p className="mt-2 text-sm font-medium leading-6 text-[#536174]">
                  Use <span className="font-mono font-bold">/ship</span> for same-origin proxying to the real Ship API. Authenticated probes need a bearer token with the scopes they exercise.
                </p>
                <div className="mt-4 grid gap-4">
                  <Field label="Ship app URL" value={shipAppUrl} onChange={(value) => { setShipAppUrl(value); persistField(SHIP_APP_URL_KEY, value); }} />
                  <Field label="Ship API/proxy URL" value={shipApiBaseUrl} onChange={(value) => { setShipApiBaseUrl(value); persistField(SHIP_API_BASE_URL_KEY, value); }} />
                  <Field label="Bearer token" value={accessToken} onChange={(value) => { setAccessToken(value); persistField(ACCESS_TOKEN_KEY, value); }} placeholder="Paste access token for authenticated checks" />
                  <Field label="Document title" value={documentTitle} onChange={setDocumentTitle} />
                </div>
                <div className="mt-5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {liveCheckOrder.map((kind) => (
                    <LiveCheckButton
                      key={kind}
                      kind={kind}
                      result={liveResults[kind]}
                      onClick={() => runLiveCheck(kind)}
                    />
                  ))}
                </div>
              </div>

              <div className="min-w-0 overflow-hidden rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
                <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#0e9f6e]">OAuth helper</p>
                <h2 className="mt-2 text-xl font-extrabold">Browser PKCE plus full-PRD scopes</h2>
                <p className="mt-2 text-sm font-medium leading-6 text-[#536174]">
                  PKCE still proves the browser integration, while the same client id can be used by the device-code probe when the app is public and requests the selected scopes.
                </p>
                <div className="mt-4 grid gap-4">
                  <Field label="Client ID" value={clientId} onChange={(value) => { setClientId(value); persistField(CLIENT_ID_KEY, value); }} placeholder="ship_oac_..." />
                  <Field label="Redirect URI" value={redirectUri} onChange={(value) => { setRedirectUri(value); persistField(REDIRECT_URI_KEY, value); }} />
                  <Field label="Scopes" value={requestedScopes} onChange={setRequestedScopes} multiline />
                </div>
                <div className="mt-5 flex flex-wrap gap-2">
                  <button type="button" onClick={useThisPageAsRedirectUri} className="rounded-md border border-[#dbe3ec] bg-white px-4 py-2 text-sm font-extrabold text-[#172033]">
                    Use this page
                  </button>
                  <button type="button" onClick={generatePkce} className="rounded-md bg-[#0e9f6e] px-4 py-2 text-sm font-extrabold text-white">
                    Generate PKCE
                  </button>
                  {pkce && (
                    <a href={pkce.authorizeUrl} className="rounded-md border border-[#ccebdc] bg-[#ecfdf3] px-4 py-2 text-sm font-extrabold text-[#067647]">
                      Open authorize URL
                    </a>
                  )}
                </div>
                {pkce && (
                  <div className="mt-4 rounded-md border border-[#dbe3ec] bg-[#fafbfc] p-3">
                    <CopyRow label="code_verifier" value={pkce.verifier} copied={copied} onCopy={copyText} />
                    <CopyRow label="code_challenge" value={pkce.challenge} copied={copied} onCopy={copyText} />
                    <CopyRow label="state" value={pkce.state} copied={copied} onCopy={copyText} />
                    <CopyRow label="authorize_url" value={pkce.authorizeUrl} copied={copied} onCopy={copyText} />
                  </div>
                )}
                {pkceError && (
                  <p role="alert" className="mt-4 rounded-md border border-[#ffd79b] bg-[#fff7ea] p-3 text-sm font-bold text-[#9a5a00]">
                    {pkceError}
                  </p>
                )}
                {(oauthCallback.code || oauthCallback.error) && (
                  <div className="mt-4 rounded-md border border-[#cbd8ff] bg-[#eef4ff] p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#2c47c8]">OAuth callback</p>
                        <h3 className="mt-1 text-base font-extrabold text-[#172033]">
                          {oauthCallback.error ? 'Authorization returned an error' : 'Authorization code captured'}
                        </h3>
                      </div>
                      <button type="button" onClick={clearOAuthCallback} className="rounded-md border border-[#cbd8ff] bg-white px-3 py-2 text-xs font-extrabold text-[#172033]">
                        Clear
                      </button>
                    </div>
                    {oauthCallback.error ? (
                      <p className="mt-3 text-sm font-bold text-[#9a5a00]">
                        {oauthCallback.error}{oauthCallback.errorDescription ? `: ${oauthCallback.errorDescription}` : ''}
                      </p>
                    ) : (
                      <div className="mt-3">
                        <CopyRow label="code" value={oauthCallback.code} copied={copied} onCopy={copyText} />
                        <CopyRow label="state" value={oauthCallback.state} copied={copied} onCopy={copyText} />
                        <button type="button" onClick={exchangeCallbackCode} className="mt-3 rounded-md bg-[#172033] px-4 py-2 text-sm font-extrabold text-white">
                          Exchange for token
                        </button>
                      </div>
                    )}
                  </div>
                )}
                {tokenExchangeResult && (
                  <div className="mt-4">
                    <ResultCard kind="oauth/token" result={tokenExchangeResult} />
                  </div>
                )}
              </div>
            </section>

            <section className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
              <div className="flex flex-wrap items-end justify-between gap-3">
                <div>
                  <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#4353ff]">Check output</p>
                  <h2 className="mt-2 text-xl font-extrabold">Live results</h2>
                </div>
                <span className="rounded-full bg-[#eef4ff] px-3 py-1 text-xs font-extrabold text-[#2c47c8]">
                  {completedLiveChecks} passing in this browser session
                </span>
              </div>
              <div className="mt-4 grid gap-3 lg:grid-cols-2">
                {Object.entries(liveResults).length === 0 ? (
                  <p className="rounded-md border border-[#e2e8f0] bg-[#fafbfc] p-4 text-sm font-medium text-[#536174]">
                    Run a live check to see real server output. Empty is intentional: this page does not pre-bake passing states.
                  </p>
                ) : (
                  Object.entries(liveResults).map(([kind, result]) => (
                    <ResultCard key={kind} kind={kind} result={result} />
                  ))
                )}
              </div>
            </section>
          </div>
        </section>

        <section id="final-drill" className="grid gap-5 py-5 lg:grid-cols-[0.9fr_1.1fr]">
          <div className="rounded-lg border border-[#293548] bg-[#121926] p-5 text-white shadow-[0_24px_80px_rgba(18,25,38,0.20)] sm:p-6">
            <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#8ab4ff]">Signature challenge</p>
            <h2 className="mt-2 text-2xl font-extrabold">Time to first event</h2>
            <p className="mt-3 text-sm font-medium leading-6 text-[#b9c4d6]">
              The final demo is not another browser click path. It is a clean terminal loop that installs the SDK, logs in with device flow,
              creates a document, receives a signed webhook, verifies it with the SDK helper, and replays the delivery.
            </p>
            <pre className="mt-5 whitespace-pre-wrap rounded-md border border-[#2b3548] bg-[#0d1320] p-4 font-mono text-xs leading-6 text-[#d7dee9]">
{`$ pnpm install @ship/sdk
$ ship login
$ ship docs create --title "hello"
$ ship webhooks tail
-> document.created verified`}
            </pre>
          </div>

          <div className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
            <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#ff5c7a]">Drill stages</p>
            <h2 className="mt-2 text-2xl font-extrabold">What the final PRD adds beyond MVP</h2>
            <div className="mt-5 grid gap-3 md:grid-cols-2">
              {postMvpProofItems.map((item, index) => (
                <div key={item} className="rounded-md border border-[#e2e8f0] bg-[#fafbfc] p-4">
                  <p className="text-xs font-extrabold text-[#4353ff]">Stage {index + 1}</p>
                  <p className="mt-2 text-sm font-bold leading-5 text-[#172033]">{item}</p>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section id="packet" className="grid gap-5 py-5 lg:grid-cols-[0.92fr_1.08fr]">
          <div className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
            <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#ffb020]">Grader packet</p>
            <h2 className="mt-2 text-2xl font-extrabold">Final handoff</h2>
            <p className="mt-3 text-sm font-medium leading-6 text-[#536174]">
              Fill this before the walkthrough. It stays in localStorage so the same browser can be reused for rehearsal.
            </p>
            <div className="mt-5 grid gap-4">
              <Field label="Deployed Ship URL" value={deploymentPacket.appUrl} onChange={(value) => setPacketValue('appUrl', value)} />
              <Field label="Published OpenAPI spec URL" value={deploymentPacket.specUrl} onChange={(value) => setPacketValue('specUrl', value)} />
              <Field label="Full-scope OAuth app" value={deploymentPacket.readonlyApp} onChange={(value) => setPacketValue('readonlyApp', value)} placeholder="client_id, scopes, redirect URI" />
              <Field label="Final drill / CI run" value={deploymentPacket.regressionRun} onChange={(value) => setPacketValue('regressionRun', value)} placeholder="CI run URL or command transcript" />
            </div>
          </div>

          <div className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
            <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#0e9f6e]">Command rail</p>
            <h2 className="mt-2 text-2xl font-extrabold">Copyable proof commands</h2>
            <div className="mt-5 grid gap-3">
              {proofCommands.map((command) => (
                <CopyRow key={command} label="$" value={command} copied={copied} onCopy={copyText} />
              ))}
            </div>
            <div className="mt-5 rounded-md border border-[#dbe3ec] bg-[#fafbfc] p-4">
              <p className="text-sm font-extrabold text-[#172033]">What to narrate</p>
              <p className="mt-2 text-sm font-medium leading-6 text-[#536174]">
                The MVP made the first public API usable. The final PRD proof is that OAuth apps, the CLI, examples, agent path, webhooks,
                rate limits, audit logs, and SDK parity all use the same front door.
              </p>
            </div>
          </div>
        </section>

        <section id="mvp-baseline" className="mb-8 rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#687386]">MVP baseline</p>
              <h2 className="mt-2 text-2xl font-extrabold text-[#172033]">The original hard gates are the foundation, not the story.</h2>
              <p className="mt-3 max-w-3xl text-sm font-medium leading-6 text-[#536174]">
                Keep this section for questions and traceability. The main walkthrough should stay on the PRD capabilities that landed after the MVP gates.
              </p>
            </div>
            <span className="rounded-full bg-[#eef4ff] px-3 py-1 font-mono text-xs font-bold text-[#2c47c8]">{mvpRequirements.length} gates</span>
          </div>
          <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            {mvpRequirements.map((requirement) => (
              <div key={requirement.id} className="rounded-md border border-[#e2e8f0] bg-[#fafbfc] p-4">
                <p className="text-xs font-extrabold text-[#4353ff]">Gate {requirementIndex.get(requirement.id)}</p>
                <p className="mt-2 text-sm font-extrabold leading-5 text-[#172033]">{requirement.title}</p>
                <p className="mt-1 text-xs font-medium leading-5 text-[#536174]">{requirement.short}</p>
              </div>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}

const liveCheckLabels: Record<LiveCheckKind, string> = {
  'platform-spec': 'Full spec',
  'rate-limit-headers': 'Rate headers',
  'device-code': 'Device code',
  'issues-list': 'Issues list',
  'sprints-list': 'Sprints list',
  'webhooks-list': 'Webhooks list',
  'webhook-deliveries': 'Delivery log',
  openapi: 'OpenAPI',
  me: '/me',
  'documents-list': 'Docs list',
  'documents-create': 'Create doc',
  'missing-token': 'Missing token',
  'invalid-token': 'Invalid token',
};

function LiveCheckButton({
  kind,
  result,
  onClick,
  variant = 'light',
}: {
  kind: LiveCheckKind;
  result?: LiveResult;
  onClick: () => void;
  variant?: 'light' | 'dark';
}) {
  const status = result?.running ? 'Running' : result ? (result.ok ? 'Passed' : 'Failed') : 'Ready';
  const isDark = variant === 'dark';
  const toneClass = result?.running
    ? isDark
      ? 'border-white/30 bg-white/10 text-white'
      : 'border-[#cbd8ff] bg-[#eef4ff] text-[#2c47c8]'
    : result?.ok
      ? isDark
        ? 'border-white/30 bg-white/10 text-white'
        : 'border-[#bdebd6] bg-[#ecfdf3] text-[#067647]'
      : result
        ? isDark
          ? 'border-white/30 bg-white/10 text-white'
          : 'border-[#ffd79b] bg-[#fff7ea] text-[#9a5a00]'
        : isDark
          ? 'border-white/20 bg-white/5 text-white/80'
          : 'border-[#dbe3ec] bg-white text-[#687386]';
  const buttonClass = isDark
    ? 'min-h-[3.25rem] min-w-0 rounded-md bg-[#172033] px-4 py-2 text-left text-sm font-extrabold text-white transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] active:scale-[0.98] disabled:cursor-wait disabled:opacity-80'
    : 'min-h-[3.25rem] min-w-0 rounded-md border border-[#dbe3ec] bg-[#fafbfc] px-3 py-2 text-left text-sm font-extrabold text-[#172033] transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] hover:bg-white active:scale-[0.98] disabled:cursor-wait disabled:opacity-80';

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={Boolean(result?.running)}
      aria-busy={Boolean(result?.running)}
      className={buttonClass}
    >
      <span className="block leading-5 text-balance">{isDark ? `Run ${liveCheckLabels[kind]}` : liveCheckLabels[kind]}</span>
      <span aria-live="polite" className={`mt-1 inline-flex rounded-full border px-2 py-0.5 text-[0.68rem] font-extrabold uppercase tracking-[0.08em] ${toneClass}`}>
        {status}
      </span>
    </button>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  multiline = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  multiline?: boolean;
}) {
  return (
    <label className="grid min-w-0 gap-1.5">
      <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#687386]">{label}</span>
      {multiline ? (
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          rows={2}
          className="min-h-16 min-w-0 w-full resize-y rounded-md border border-[#dbe3ec] bg-[#fafbfc] px-3 py-2 text-sm font-semibold leading-6 text-[#172033] outline-none transition focus:border-[#4353ff]"
        />
      ) : (
        <input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          placeholder={placeholder}
          className="min-h-11 min-w-0 w-full rounded-md border border-[#dbe3ec] bg-[#fafbfc] px-3 text-sm font-semibold text-[#172033] outline-none transition focus:border-[#4353ff]"
        />
      )}
    </label>
  );
}

function CopyRow({
  label,
  value,
  copied,
  onCopy,
}: {
  label: string;
  value: string;
  copied: string | null;
  onCopy: (label: string, value: string) => void;
}) {
  return (
    <div className="grid min-w-0 gap-2 border-b border-[#e2e8f0] py-3 last:border-b-0 sm:grid-cols-[8rem_minmax(0,1fr)_auto] sm:items-center">
      <span className="min-w-0 font-mono text-xs font-bold text-[#687386]">{label}</span>
      <code className="min-w-0 break-all rounded-md bg-[#f1f4f8] px-3 py-2 font-mono text-xs font-semibold leading-5 text-[#172033]">
        {value}
      </code>
      <button
        type="button"
        onClick={() => onCopy(label, value)}
        className="justify-self-start rounded-md border border-[#dbe3ec] bg-white px-3 py-2 text-xs font-extrabold text-[#172033] sm:justify-self-auto"
      >
        {copied === label ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

function ResultCard({ kind, result }: { kind: string; result: LiveResult }) {
  const tone = result.running ? 'running' : result.ok ? 'ok' : 'warn';
  const cardClass = {
    running: 'border-[#cbd8ff] bg-[#eef4ff]',
    ok: 'border-[#bdebd6] bg-[#ecfdf3]',
    warn: 'border-[#ffd79b] bg-[#fff7ea]',
  }[tone];
  const titleClass = {
    running: 'text-[#2c47c8]',
    ok: 'text-[#067647]',
    warn: 'text-[#9a5a00]',
  }[tone];

  return (
    <article className={`rounded-md border p-4 ${cardClass}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={`text-sm font-extrabold ${titleClass}`}>{result.title}</h3>
        <span className="rounded-full bg-white px-2 py-1 font-mono text-xs font-bold text-[#536174]">
          {kind}{typeof result.status === 'number' ? ` / ${result.status}` : ''}
        </span>
      </div>
      <p className="mt-2 text-sm font-medium leading-6 text-[#536174]">{result.detail}</p>
      {result.body && (
        <pre className="mt-3 max-h-56 overflow-auto rounded-md bg-[#10151f] p-3 font-mono text-xs leading-5 text-[#d7dee9]">
          {result.body}
        </pre>
      )}
    </article>
  );
}
