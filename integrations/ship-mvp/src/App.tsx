import { useMemo, useState } from 'react';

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

type LiveCheckKind =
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
  'TTFE drill from clean install to verified webhook',
  'Device Authorization Grant CLI login',
  'Webhook retry schedule, DLQ, and replay',
  'SDK webhook verifier tamper and timestamp failures',
  'CI drill threshold for final submission',
];

const requirementIndex = new Map(mvpRequirements.map((requirement, index) => [requirement.id, index + 1]));
const liveCheckOrder: LiveCheckKind[] = ['openapi', 'missing-token', 'invalid-token', 'documents-list', 'documents-create', 'me'];
const DEFAULT_SHIP_APP_URL = import.meta.env.VITE_SHIP_BASE_URL || 'https://ship.demos.kevinferretti.com';
const DEFAULT_SHIP_API_BASE_URL = import.meta.env.VITE_SHIP_API_BASE_URL || '/ship';
const CONFIGURED_MVP_REDIRECT_URI = import.meta.env.VITE_MVP_REDIRECT_URI;
const DEFAULT_MVP_REDIRECT_URI = CONFIGURED_MVP_REDIRECT_URI || 'https://ship-mvp.demos.kevinferretti.com/';
const STORAGE_PREFIX = 'ship-mvp';
const REDIRECT_URI_KEY = `${STORAGE_PREFIX}:redirect-uri`;
const SHIP_APP_URL_KEY = `${STORAGE_PREFIX}:ship-app-url`;
const SHIP_API_BASE_URL_KEY = `${STORAGE_PREFIX}:ship-api-base-url`;
const ACCESS_TOKEN_KEY = `${STORAGE_PREFIX}:token`;
const CLIENT_ID_KEY = `${STORAGE_PREFIX}:client-id`;
const PKCE_VERIFIER_KEY = `${STORAGE_PREFIX}:pkce-verifier`;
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

function base64UrlEncode(bytes: Uint8Array) {
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

const SHA_256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5,
  0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5,
  0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(value: number, amount: number) {
  return (value >>> amount) | (value << (32 - amount));
}

export function sha256Bytes(input: Uint8Array): Uint8Array {
  const paddedLength = input.length + 1 + ((64 - ((input.length + 1 + 8) % 64)) % 64) + 8;
  const message = new Uint8Array(paddedLength);
  message.set(input);
  message[input.length] = 0x80;

  const view = new DataView(message.buffer);
  const bitLength = input.length * 8;
  view.setUint32(message.length - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(message.length - 4, bitLength >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const words = new Uint32Array(64);

  for (let chunk = 0; chunk < message.length; chunk += 64) {
    for (let index = 0; index < 16; index++) {
      words[index] = view.getUint32(chunk + index * 4, false);
    }

    for (let index = 16; index < 64; index++) {
      const s0 = rotateRight(words[index - 15], 7) ^ rotateRight(words[index - 15], 18) ^ (words[index - 15] >>> 3);
      const s1 = rotateRight(words[index - 2], 17) ^ rotateRight(words[index - 2], 19) ^ (words[index - 2] >>> 10);
      words[index] = (words[index - 16] + s0 + words[index - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let index = 0; index < 64; index++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA_256_ROUND_CONSTANTS[index] + words[index]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const digest = new Uint8Array(32);
  const digestView = new DataView(digest.buffer);
  [h0, h1, h2, h3, h4, h5, h6, h7].forEach((value, index) => {
    digestView.setUint32(index * 4, value, false);
  });
  return digest;
}

export function createFallbackPkceChallenge(verifier: string) {
  return base64UrlEncode(sha256Bytes(new TextEncoder().encode(verifier)));
}

async function createPkceChallenge(verifier: string) {
  const browserCrypto = globalThis.crypto;
  if (browserCrypto?.subtle) {
    const digest = await browserCrypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    return base64UrlEncode(new Uint8Array(digest));
  }
  return createFallbackPkceChallenge(verifier);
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

function hasApiErrorShape(value: unknown) {
  if (!isRecord(value)) return false;
  return (
    typeof value.code === 'string'
    && typeof value.message === 'string'
    && typeof value.request_id === 'string'
  );
}

export function App() {
  const [activeRequirementId, setActiveRequirementId] = useState<RequirementId>('oauth-app-registration');
  const [shipAppUrl, setShipAppUrl] = useState(() => getStoredValue(SHIP_APP_URL_KEY, DEFAULT_SHIP_APP_URL));
  const [shipApiBaseUrl, setShipApiBaseUrl] = useState(() => getStoredValue(SHIP_API_BASE_URL_KEY, DEFAULT_SHIP_API_BASE_URL));
  const [accessToken, setAccessToken] = useState(() => getStoredValue(ACCESS_TOKEN_KEY, ''));
  const [clientId, setClientId] = useState(() => getStoredValue(CLIENT_ID_KEY, ''));
  const [redirectUri, setRedirectUri] = useState(getInitialRedirectUri);
  const [requestedScopes, setRequestedScopes] = useState('documents:read documents:write');
  const [documentTitle, setDocumentTitle] = useState('MVP demo document');
  const [liveResults, setLiveResults] = useState<Record<string, LiveResult>>({});
  const [pkce, setPkce] = useState<PkceState | null>(null);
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

  const activeRequirement = mvpRequirements.find((requirement) => requirement.id === activeRequirementId) ?? mvpRequirements[0];
  const completedLiveChecks = useMemo(
    () => Object.values(liveResults).filter((result) => result.ok).length,
    [liveResults]
  );
  const proofCommands = useMemo(() => [
    'pnpm --filter @ship/api plugforge:grader-app',
    'pnpm --filter @ship/api plugforge:openapi',
    'pnpm --dir integrations/ship-mvp build',
    'docker compose -f integrations/ship-mvp/docker-compose.yml up -d --build',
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
      const verifierBytes = new Uint8Array(32);
      const browserCrypto = globalThis.crypto;
      if (!browserCrypto?.getRandomValues) {
        throw new Error('Browser crypto.getRandomValues is required to generate a PKCE verifier.');
      }
      browserCrypto.getRandomValues(verifierBytes);
      const verifier = base64UrlEncode(verifierBytes);
      const challenge = await createPkceChallenge(verifier);
      const state = `mvp-demo-${Date.now()}`;
      const authorizeUrl = new URL(makeShipUrl('/oauth/authorize'));
      authorizeUrl.searchParams.set('response_type', 'code');
      authorizeUrl.searchParams.set('client_id', clientId || 'ship_oac_replace_me');
      authorizeUrl.searchParams.set('redirect_uri', redirectUri);
      authorizeUrl.searchParams.set('scope', requestedScopes);
      authorizeUrl.searchParams.set('code_challenge', challenge);
      authorizeUrl.searchParams.set('code_challenge_method', 'S256');
      authorizeUrl.searchParams.set('state', state);
      persistField(PKCE_VERIFIER_KEY, verifier);
      persistField(PKCE_STATE_KEY, state);
      persistField(REDIRECT_URI_KEY, redirectUri);
      setPkce({ verifier, challenge, state, authorizeUrl: authorizeUrl.toString() });
    } catch (error) {
      setPkce(null);
      setPkceError(error instanceof Error ? error.message : 'Failed to generate PKCE verifier and challenge.');
    }
  }

  async function exchangeCallbackCode() {
    setTokenExchangeResult({
      ok: false,
      title: 'Exchanging code...',
      detail: 'Calling /oauth/token with the saved PKCE verifier.',
    });

    const code = oauthCallback.code;
    const verifier = pkce?.verifier || getStoredValue(PKCE_VERIFIER_KEY, '');
    const expectedState = getStoredValue(PKCE_STATE_KEY, '');

    if (!code || !clientId || !redirectUri || !verifier) {
      setTokenExchangeResult({
        ok: false,
        title: 'Missing OAuth exchange input',
        detail: 'Expected code, client_id, redirect_uri, and saved code_verifier.',
      });
      return;
    }

    if (expectedState && oauthCallback.state && expectedState !== oauthCallback.state) {
      setTokenExchangeResult({
        ok: false,
        title: 'State mismatch',
        detail: 'The callback state does not match the state generated with this PKCE verifier.',
      });
      return;
    }

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
    });

    try {
      const response = await fetch(makeApiUrl('/oauth/token'), {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      });
      const payload = await response.json();
      const token = isRecord(payload) && typeof payload.access_token === 'string' ? payload.access_token : '';

      if (response.ok && token) {
        setAccessToken(token);
        persistField(ACCESS_TOKEN_KEY, token);
      }

      setTokenExchangeResult({
        ok: response.ok && Boolean(token),
        status: response.status,
        title: response.ok && token ? 'Access token captured' : 'Token exchange failed',
        detail: response.ok && token ? 'Bearer token was saved into the live-check configuration.' : 'Expected /oauth/token to return an access_token.',
        body: compactJson(payload),
      });
    } catch (error) {
      setTokenExchangeResult({
        ok: false,
        title: 'Token exchange request failed',
        detail: error instanceof Error ? error.message : 'Unknown token exchange failure',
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
      if (kind === 'openapi') {
        response = await fetch(makeApiUrl('/api/v1/openapi.json'), { headers: { Accept: 'application/json' } });
      } else if (kind === 'me') {
        response = await fetch(makeApiUrl('/api/v1/me'), { headers });
      } else if (kind === 'documents-create') {
        response = await fetch(makeApiUrl('/api/v1/documents'), {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: documentTitle }),
        });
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
          detail: error instanceof Error ? error.message : 'Unknown request failure',
        },
      }));
    }
  }

  function evaluateResult(kind: LiveCheckKind, response: Response, body: unknown): LiveResult {
    if (kind === 'openapi') {
      const openapi = isRecord(body) ? body.openapi : undefined;
      const paths = isRecord(body) && isRecord(body.paths) ? body.paths : {};
      const hasDocuments = Object.keys(paths).some((path) => path.includes('/api/v1/documents') || path.includes('/documents'));
      const ok = response.ok && typeof openapi === 'string' && openapi.startsWith('3.1') && hasDocuments;
      return {
        ok,
        status: response.status,
        title: ok ? 'OpenAPI 3.1 spec is live' : 'OpenAPI check needs attention',
        detail: ok ? 'Spec is reachable and includes document routes.' : 'Expected openapi 3.1 and document paths from generated metadata.',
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
            <span className="flex h-8 w-8 items-center justify-center rounded-md bg-[#172033] text-xs font-extrabold text-white">SM</span>
            <span className="text-base font-extrabold">Ship MVP</span>
          </a>
          <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
            <a className="rounded-full bg-[#172033] px-3 py-2 text-white" href="#mvp-gates">MVP gates</a>
            <a className="rounded-full bg-[#eef3f8] px-3 py-2 text-[#536174]" href="#live-checks">Live checks</a>
            <a className="rounded-full bg-[#eef3f8] px-3 py-2 text-[#536174]" href="#packet">Grader packet</a>
            <a className="rounded-full bg-[#fff2d9] px-3 py-2 text-[#915a00]" href="#post-mvp">TTFE later</a>
          </div>
        </nav>

        <section id="top" className="grid gap-5 py-8 lg:grid-cols-[1.08fr_0.92fr] lg:py-12">
          <div className="rounded-lg border border-[#dbe3ec] bg-white p-6 shadow-[0_22px_70px_rgba(23,32,51,0.08)] sm:p-8 lg:p-10">
            <p className="inline-flex rounded-full border border-[#cbd8ff] bg-[#eef4ff] px-3 py-1 text-[10px] font-extrabold uppercase tracking-[0.18em] text-[#2c47c8]">
              Tuesday MVP scope
            </p>
            <h1 className="mt-5 max-w-3xl text-4xl font-extrabold leading-[1.02] tracking-normal text-[#172033] sm:text-5xl lg:text-6xl">
              Demo the hard gates without turning TTFE into MVP.
            </h1>
            <p className="mt-5 max-w-2xl text-base font-medium leading-7 text-[#536174]">
              This page is a proof cockpit for the listed MVP requirements in <span className="font-semibold text-[#172033]">reqs/PRD.md</span>.
              Use it to walk app registration, PKCE, bearer auth, documents API, ApiError, scopes, OpenAPI, SDK smoke, regressions, and deployment proof.
            </p>
            <div className="mt-7 flex flex-wrap gap-3">
              <a className="group inline-flex items-center gap-3 rounded-md bg-[#172033] px-5 py-3 text-sm font-extrabold text-white transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] active:scale-[0.98]" href="#mvp-gates">
                Start MVP walkthrough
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
                <p className="text-xs font-bold uppercase tracking-[0.18em] text-[#8ab4ff]">MVP proof run</p>
                <h2 className="mt-2 text-2xl font-extrabold">No fake green checks</h2>
              </div>
              <span className="rounded-full bg-[#10a371] px-3 py-1 text-xs font-extrabold text-white">{mvpRequirements.length} hard gates</span>
            </div>
            <div className="mt-5 overflow-hidden rounded-lg border border-[#2b3548] bg-[#0d1320]">
              <div className="flex min-h-10 items-center gap-2 border-b border-[#2b3548] bg-[#151d2b] px-4">
                <span className="h-2.5 w-2.5 rounded-full bg-[#ff5c7a]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#ffb020]" />
                <span className="h-2.5 w-2.5 rounded-full bg-[#0e9f6e]" />
                <span className="ml-2 font-mono text-xs text-[#91a0b8]">mvp-proof.sh</span>
              </div>
              <pre className="whitespace-pre-wrap p-5 font-mono text-xs leading-6 text-[#d7dee9] sm:text-sm">
                {proofCommands.map((command) => `$ ${command}`).join('\n')}
                {'\nPASS only when the running app and tests prove it'}
              </pre>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3">
              {[
                ['live checks', `${completedLiveChecks}`],
                ['mvp gates', `${mvpRequirements.length}`],
                ['ttfe status', 'post-MVP'],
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

        <section id="mvp-gates" className="grid gap-5 lg:grid-cols-[minmax(20rem,24rem)_minmax(0,1fr)]">
          <aside className="min-w-0 rounded-lg border border-[#dbe3ec] bg-white p-4 shadow-[0_18px_60px_rgba(23,32,51,0.06)]">
            <div className="flex items-center justify-between gap-3">
              <div>
                <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#4353ff]">MVP only</p>
                <h2 className="mt-1 text-xl font-extrabold">Hard gates</h2>
              </div>
              <span className="rounded-full bg-[#eef4ff] px-3 py-1 text-xs font-extrabold text-[#2c47c8]">
                {mvpRequirements.length} items
              </span>
            </div>
            <div className="mt-4 grid gap-2">
              {mvpRequirements.map((requirement) => {
                const active = requirement.id === activeRequirement.id;
                return (
                  <button
                    key={requirement.id}
                    type="button"
                    onClick={() => setActiveRequirementId(requirement.id)}
                    aria-pressed={active}
                    className={`min-h-[4.25rem] rounded-md border px-3 py-2 text-left transition duration-500 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                      active
                        ? 'border-[#4353ff] bg-[#eef4ff] text-[#172033] shadow-[0_14px_34px_rgba(67,83,255,0.12)]'
                        : 'border-[#e2e8f0] bg-[#fafbfc] text-[#536174] hover:border-[#cbd8ff] hover:bg-white'
                    }`}
                  >
                    <span className="flex items-center gap-3">
                      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-xs font-extrabold ${active ? 'bg-[#4353ff] text-white' : 'bg-[#e9eef5] text-[#536174]'}`}>
                        {requirementIndex.get(requirement.id)}
                      </span>
                      <span>
                        <span className="block text-sm font-extrabold text-[#172033]">{requirement.title}</span>
                        <span className="mt-1 block text-xs leading-5">{requirement.short}</span>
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
                  <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#0e9f6e]">Selected proof</p>
                  <h2 className="mt-2 text-3xl font-extrabold text-[#172033]">{activeRequirement.title}</h2>
                  <p className="mt-3 max-w-3xl text-sm font-medium leading-6 text-[#536174]">{activeRequirement.proof}</p>
                </div>
                {activeRequirement.scope && (
                  <span className="rounded-full border border-[#cbd8ff] bg-[#eef4ff] px-3 py-1 font-mono text-xs font-bold text-[#2c47c8]">
                    {activeRequirement.scope}
                  </span>
                )}
              </div>

              <div className="mt-6 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
                {activeRequirement.demo.map((step, index) => (
                  <div key={step} className="rounded-md border border-[#e2e8f0] bg-[#fafbfc] p-4">
                    <p className="text-xs font-extrabold text-[#4353ff]">Step {index + 1}</p>
                    <p className="mt-2 text-sm font-bold leading-5 text-[#172033]">{step}</p>
                  </div>
                ))}
              </div>

              {activeRequirement.liveChecks && (
                <div className="mt-6 flex flex-wrap gap-2">
                  {activeRequirement.liveChecks.map((kind) => (
                    <LiveCheckButton
                      key={kind}
                      kind={kind}
                      result={liveResults[kind]}
                      onClick={() => runLiveCheck(kind)}
                      variant="dark"
                    />
                  ))}
                </div>
              )}
            </section>

            <section id="live-checks" className="grid min-w-0 gap-5 xl:grid-cols-[minmax(22rem,0.76fr)_minmax(0,1.24fr)]">
              <div className="min-w-0 rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
                <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#ff5c7a]">Live server</p>
                <h2 className="mt-2 text-xl font-extrabold">Configuration</h2>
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
                <h2 className="mt-2 text-xl font-extrabold">Generate PKCE authorize URL</h2>
                <div className="mt-4 grid gap-4">
                  <Field label="Client ID" value={clientId} onChange={(value) => { setClientId(value); persistField(CLIENT_ID_KEY, value); }} placeholder="ship_oac_..." />
                  <Field label="Redirect URI" value={redirectUri} onChange={(value) => { setRedirectUri(value); persistField(REDIRECT_URI_KEY, value); }} />
                  <Field label="Scopes" value={requestedScopes} onChange={setRequestedScopes} />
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

        <section id="packet" className="grid gap-5 py-5 lg:grid-cols-[0.92fr_1.08fr]">
          <div className="rounded-lg border border-[#dbe3ec] bg-white p-5 shadow-[0_18px_60px_rgba(23,32,51,0.06)] sm:p-6">
            <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#ffb020]">Grader packet</p>
            <h2 className="mt-2 text-2xl font-extrabold">Deployment handoff</h2>
            <p className="mt-3 text-sm font-medium leading-6 text-[#536174]">
              Fill this before the walkthrough. It stays in localStorage so the same browser can be reused for rehearsal.
            </p>
            <div className="mt-5 grid gap-4">
              <Field label="Deployed Ship URL" value={deploymentPacket.appUrl} onChange={(value) => setPacketValue('appUrl', value)} />
              <Field label="Published OpenAPI spec URL" value={deploymentPacket.specUrl} onChange={(value) => setPacketValue('specUrl', value)} />
              <Field label="Readonly OAuth app" value={deploymentPacket.readonlyApp} onChange={(value) => setPacketValue('readonlyApp', value)} placeholder="client_id, scopes, redirect URI" />
              <Field label="Regression/baseline run" value={deploymentPacket.regressionRun} onChange={(value) => setPacketValue('regressionRun', value)} placeholder="CI run URL or command transcript" />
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
                A small public API that matches its generated spec beats a sprawling API that contradicts it.
                This demo keeps the story anchored to that PRD line.
              </p>
            </div>
          </div>
        </section>

        <section id="post-mvp" className="mb-8 rounded-lg border border-[#ffd79b] bg-[#fff7ea] p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs font-extrabold uppercase tracking-[0.16em] text-[#9a5a00]">Post-MVP proof</p>
              <h2 className="mt-2 text-2xl font-extrabold text-[#172033]">TTFE is the signature challenge, not the MVP gate.</h2>
              <p className="mt-3 max-w-3xl text-sm font-medium leading-6 text-[#6d4b16]">
                Keep this visible for the final arc, but do not let it crowd the Tuesday demo. The MVP must pass before the TTFE drill becomes meaningful.
              </p>
            </div>
            <span className="rounded-full bg-white px-3 py-1 font-mono text-xs font-bold text-[#9a5a00]">final drill</span>
          </div>
          <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-5">
            {postMvpProofItems.map((item) => (
              <div key={item} className="rounded-md border border-[#ffd79b] bg-white/70 p-4 text-sm font-bold leading-5 text-[#6d4b16]">
                {item}
              </div>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}

const liveCheckLabels: Record<LiveCheckKind, string> = {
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
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="grid min-w-0 gap-1.5">
      <span className="text-xs font-extrabold uppercase tracking-[0.12em] text-[#687386]">{label}</span>
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        className="min-h-11 min-w-0 w-full rounded-md border border-[#dbe3ec] bg-[#fafbfc] px-3 text-sm font-semibold text-[#172033] outline-none transition focus:border-[#4353ff]"
      />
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
