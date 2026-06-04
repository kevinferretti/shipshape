import { DocumentsClient } from './documents/DocumentsClient.js';
import { AgentClient } from './agent/AgentClient.js';
import { IssuesClient } from './issues/IssuesClient.js';
import { SprintsClient } from './sprints/SprintsClient.js';
import { WebhooksClient } from './webhooks/WebhooksClient.js';
import { createPkcePair, randomBase64Url } from './auth/pkce.js';
import {
  ShipHttpError,
  ShipNetworkError,
  createShipApiError,
  isShipApiErrorResponse,
} from './errors.js';
import type {
  ShipAuthorizationCodeFlow,
  DeviceLoginOptions,
  DeviceLoginPrompt,
  ShipClientAuthorizationCodeFlowOptions,
  ShipClientFromTokenStoreOptions,
  ShipClientOptions,
  ShipMe,
  ShipTokenSet,
} from './types.js';

export class ShipClient {
  readonly agent: AgentClient;
  readonly documents: DocumentsClient;
  readonly issues: IssuesClient;
  readonly sprints: SprintsClient;
  readonly webhooks: WebhooksClient;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ShipClientOptions) {
    if (!options.token) {
      throw new Error('ShipClient requires a token');
    }

    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? 'http://localhost:3000');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;

    if (!this.fetchImpl) {
      throw new Error('ShipClient requires a fetch implementation');
    }

    this.agent = new AgentClient(this);
    this.documents = new DocumentsClient(this);
    this.issues = new IssuesClient(this);
    this.sprints = new SprintsClient(this);
    this.webhooks = new WebhooksClient(this);
  }

  /**
   * Starts an OAuth Authorization Code + PKCE flow.
   *
   * The helper always uses PKCE S256. It returns the authorization URL plus the
   * generated code verifier so browser or server redirect handlers can persist
   * them across the OAuth redirect. Call `exchange(code)` after validating the
   * returned state to redeem the code, save the token set, and receive an
   * authenticated `ShipClient`.
   */
  static async authorizationCodeFlow(
    options: ShipClientAuthorizationCodeFlowOptions,
  ): Promise<ShipAuthorizationCodeFlow> {
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? 'http://localhost:3000');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (!fetchImpl) {
      throw new Error('ShipClient.authorizationCodeFlow requires a fetch implementation');
    }

    const pkce = await createPkcePair(options.codeVerifier);
    const state = options.state ?? randomBase64Url(16);
    const authorizationUrl = makeBaseUrl(baseUrl, '/oauth/authorize');
    authorizationUrl.searchParams.set('response_type', 'code');
    authorizationUrl.searchParams.set('client_id', options.clientId);
    authorizationUrl.searchParams.set('redirect_uri', options.redirectUri);
    authorizationUrl.searchParams.set('code_challenge', pkce.challenge);
    authorizationUrl.searchParams.set('code_challenge_method', 'S256');
    authorizationUrl.searchParams.set('state', state);
    if (options.scope && options.scope.length > 0) {
      authorizationUrl.searchParams.set('scope', options.scope.join(' '));
    }

    return {
      authorizationUrl: authorizationUrl.toString(),
      codeVerifier: pkce.verifier,
      codeChallenge: pkce.challenge,
      codeChallengeMethod: 'S256',
      state,
      exchange: async (code: string) => {
        const tokenResponse = await oauthFormRequest<AuthorizationCodeTokenResponse>(
          fetchImpl,
          baseUrl,
          '/oauth/token',
          {
            grant_type: 'authorization_code',
            code,
            redirect_uri: options.redirectUri,
            client_id: options.clientId,
            code_verifier: pkce.verifier,
            ...(options.clientSecret ? { client_secret: options.clientSecret } : {}),
          },
        );

        const tokenSet: ShipTokenSet = {
          accessToken: tokenResponse.access_token,
          refreshToken: tokenResponse.refresh_token,
          clientId: options.clientId,
          tokenType: 'Bearer',
          expiresAt: new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString(),
          scope: parseScopeString(tokenResponse.scope),
          tokenId: tokenResponse.token_id,
        };
        await options.tokenStore.save(tokenSet);

        return new ShipClient({
          baseUrl,
          token: tokenSet.accessToken,
          fetch: fetchImpl,
        });
      },
    };
  }

  static async deviceLogin(options: DeviceLoginOptions): Promise<ShipClient> {
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? 'http://localhost:3000');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (!fetchImpl) {
      throw new Error('ShipClient.deviceLogin requires a fetch implementation');
    }

    const deviceCodeResponse = await oauthFormRequest<DeviceCodeResponse>(
      fetchImpl,
      baseUrl,
      '/oauth/device/code',
      {
        client_id: options.clientId,
        ...(options.scope && options.scope.length > 0 ? { scope: options.scope.join(' ') } : {}),
      },
    );

    const prompt: DeviceLoginPrompt = {
      userCode: deviceCodeResponse.user_code,
      verificationUri: deviceCodeResponse.verification_uri,
      verificationUriComplete: deviceCodeResponse.verification_uri_complete,
      expiresIn: deviceCodeResponse.expires_in,
      interval: deviceCodeResponse.interval,
    };
    await options.onVerificationRequired?.(prompt);

    const sleep = options.sleep ?? defaultSleep;
    let intervalSeconds = deviceCodeResponse.interval;
    const expiresAtMs = Date.now() + deviceCodeResponse.expires_in * 1000;

    while (Date.now() < expiresAtMs) {
      await sleep(intervalSeconds * 1000);

      const tokenResponse = await oauthFormRequest<DeviceTokenResponse>(
        fetchImpl,
        baseUrl,
        '/oauth/token',
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: deviceCodeResponse.device_code,
          client_id: options.clientId,
        },
        { allowOAuthErrors: true },
      );

      if (isOAuthPollingError(tokenResponse)) {
        if (tokenResponse.error === 'authorization_pending') {
          intervalSeconds = numberOrDefault(tokenResponse.interval, intervalSeconds);
          continue;
        }

        if (tokenResponse.error === 'slow_down') {
          intervalSeconds = numberOrDefault(tokenResponse.interval, intervalSeconds + 5);
          continue;
        }

        throw new ShipHttpError(
          tokenResponse.error_description ?? `OAuth device login failed: ${tokenResponse.error}`,
          400,
          tokenResponse,
        );
      }

      const tokenSet: ShipTokenSet = {
        accessToken: tokenResponse.access_token,
        refreshToken: tokenResponse.refresh_token,
        clientId: options.clientId,
        tokenType: 'Bearer',
        expiresAt: new Date(Date.now() + tokenResponse.expires_in * 1000).toISOString(),
        scope: parseScopeString(tokenResponse.scope),
        tokenId: tokenResponse.token_id,
      };
      await options.tokenStore.save(tokenSet);

      return new ShipClient({
        baseUrl,
        token: tokenSet.accessToken,
        fetch: fetchImpl,
      });
    }

    throw new ShipHttpError('OAuth device login expired', 400, {
      error: 'expired_token',
      error_description: 'Device code has expired',
    });
  }

  static async fromTokenStore(options: ShipClientFromTokenStoreOptions): Promise<ShipClient> {
    const baseUrl = normalizeBaseUrl(options.baseUrl ?? 'http://localhost:3000');
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (!fetchImpl) {
      throw new Error('ShipClient.fromTokenStore requires a fetch implementation');
    }

    const tokens = await options.tokenStore.load?.();
    if (!tokens?.accessToken) {
      throw new Error('No Ship auth token found. Run `ship login` first.');
    }

    if (!tokenNeedsRefresh(tokens.expiresAt)) {
      return new ShipClient({
        baseUrl,
        token: tokens.accessToken,
        fetch: fetchImpl,
      });
    }

    if (!tokens.refreshToken) {
      throw new Error('Ship auth token is expired. Run `ship login` again.');
    }

    const clientId = options.clientId ?? tokens.clientId;
    if (!clientId) {
      throw new Error('Ship auth token is expired and has no OAuth client id. Run `ship login` again.');
    }

    const refreshed = await oauthFormRequest<RefreshTokenResponse>(
      fetchImpl,
      baseUrl,
      '/oauth/token',
      {
        grant_type: 'refresh_token',
        refresh_token: tokens.refreshToken,
        client_id: clientId,
        ...(options.clientSecret ? { client_secret: options.clientSecret } : {}),
      },
    );

    const refreshedTokenSet: ShipTokenSet = {
      accessToken: refreshed.access_token,
      refreshToken: refreshed.refresh_token,
      clientId,
      tokenType: 'Bearer',
      expiresAt: new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
      scope: parseScopeString(refreshed.scope),
      tokenId: refreshed.token_id,
    };
    await options.tokenStore.save(refreshedTokenSet);

    return new ShipClient({
      baseUrl,
      token: refreshedTokenSet.accessToken,
      fetch: fetchImpl,
    });
  }

  async me(): Promise<ShipMe> {
    return this.request<ShipMe>('GET', '/me');
  }

  async request<TResponse>(
    method: string,
    path: string,
    options: {
      query?: URLSearchParams;
      body?: unknown;
    } = {}
  ): Promise<TResponse> {
    const url = makeBaseUrl(this.baseUrl, `/api/v1${path}`);
    if (options.query) {
      url.search = options.query.toString();
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (error) {
      throw new ShipNetworkError('Ship API request failed', { cause: error });
    }

    const body = await readJsonBody(response);

    if (!response.ok) {
      if (isShipApiErrorResponse(body)) {
        throw createShipApiError(body, response.status, {
          retryAfter: response.headers.get('Retry-After'),
        });
      }

      throw new ShipHttpError(`Ship API returned HTTP ${response.status}`, response.status, body);
    }

    return body as TResponse;
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

function makeBaseUrl(baseUrl: string, path: string): URL {
  const url = new URL(baseUrl);
  const basePath = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
  const relativePath = path.replace(/^\/+/, '');
  url.pathname = `${basePath}${relativePath}`.replace(/\/{2,}/g, '/');
  url.search = '';
  url.hash = '';
  return url;
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ShipHttpError('Ship API returned invalid JSON', response.status, text);
  }
}

type DeviceCodeResponse = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
};

type DeviceTokenSuccessResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope?: string;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  token_id?: string;
};

type RefreshTokenResponse = {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  scope?: string;
  refresh_token: string;
  refresh_token_expires_in?: number;
  token_id?: string;
};

type AuthorizationCodeTokenResponse = RefreshTokenResponse;

type DeviceTokenErrorResponse = {
  error: string;
  error_description?: string;
  interval?: number;
};

type DeviceTokenResponse = DeviceTokenSuccessResponse | DeviceTokenErrorResponse;

async function oauthFormRequest<TResponse>(
  fetchImpl: typeof fetch,
  baseUrl: string,
  path: string,
  body: Record<string, string>,
  options: { allowOAuthErrors?: boolean } = {},
): Promise<TResponse> {
  const response = await fetchImpl(makeBaseUrl(baseUrl, path), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(body),
  });
  const responseBody = await readJsonBody(response);

  if (!response.ok && !options.allowOAuthErrors) {
    throw new ShipHttpError(`Ship OAuth returned HTTP ${response.status}`, response.status, responseBody);
  }

  return responseBody as TResponse;
}

function isOAuthPollingError(response: DeviceTokenResponse): response is DeviceTokenErrorResponse {
  return 'error' in response;
}

function numberOrDefault(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function parseScopeString(scope: string | undefined): string[] {
  return scope ? scope.trim().split(/\s+/).filter(Boolean) : [];
}

function tokenNeedsRefresh(expiresAt: string): boolean {
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    return true;
  }

  return expiresAtMs <= Date.now() + 30_000;
}

async function defaultSleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}
