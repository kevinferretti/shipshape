import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { ApiError } from '../platform/api-errors/ApiError.js';
import { scopeRegistry, type ScopeDefinition } from '../platform/scopes/ScopeRegistry.js';
import { hashOAuthClientSecret, verifyOAuthClientSecret } from '../services/oauth-apps.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_MS,
  AUTHORIZATION_REQUEST_TTL_MS,
  DEVICE_CODE_DEFAULT_INTERVAL_SECONDS,
  DEVICE_CODE_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  assertRequestedScopesAllowed,
  cleanupExpiredOAuthFlowArtifacts,
  findOAuthApp,
  generateAccessToken,
  generateAuthorizationCode,
  generateCsrfToken,
  generateDeviceCode,
  generateUserCode,
  generateRefreshToken,
  getValidSession,
  hashOAuthToken,
  parseScopes,
  sha256Base64Url,
  userHasWorkspaceMembership,
  type OAuthApp,
  type OAuthClientType,
} from '../services/oauth-flow.js';

const router = Router();
const DEVICE_VERIFICATION_ATTEMPT_LIMIT = 5;
const DEVICE_VERIFICATION_LOCK_MINUTES = 15;
const SCOPE_DEFINITIONS_BY_NAME = new Map<string, ScopeDefinition>(
  scopeRegistry.list().map((definition) => [definition.name, definition]),
);

const authorizeQuerySchema = z.object({
  response_type: z.literal('code'),
  client_id: z.string().min(1),
  redirect_uri: z.string().url(),
  scope: z.string().optional().default(''),
  state: z.string().min(1),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal('S256'),
});

const resumeQuerySchema = z.object({
  request_id: z.string().uuid(),
});

const consentBodySchema = z.object({
  request_id: z.string().uuid(),
  csrf_token: z.string().optional().default(''),
  decision: z.enum(['approve', 'deny']).optional().default('approve'),
});

const authorizationCodeTokenBodySchema = z.object({
  grant_type: z.literal('authorization_code'),
  code: z.string().min(1),
  redirect_uri: z.string().url(),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  code_verifier: z.string().min(43).max(128),
});

const refreshTokenBodySchema = z.object({
  grant_type: z.literal('refresh_token'),
  refresh_token: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
});

const deviceCodeBodySchema = z.object({
  client_id: z.string().min(1),
  scope: z.string().optional().default(''),
});

const deviceVerifyQuerySchema = z.object({
  user_code: z.string().optional().default(''),
});

const deviceVerifyBodySchema = z.object({
  user_code: z.string().min(1),
  csrf_token: z.string().optional().default(''),
  decision: z.enum(['approve', 'deny']).optional().default('approve'),
});

const deviceTokenBodySchema = z.object({
  grant_type: z.literal('urn:ietf:params:oauth:grant-type:device_code'),
  device_code: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
});

const tokenBodySchema = z.discriminatedUnion('grant_type', [
  authorizationCodeTokenBodySchema,
  refreshTokenBodySchema,
  deviceTokenBodySchema,
]);

router.use((_req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  next();
});

router.post('/device/code', async (req, res, next) => {
  try {
    const parsed = deviceCodeBodySchema.parse(req.body);
    const app = await findOAuthApp(parsed.client_id);
    const scopes = parseScopes(parsed.scope);

    if (!app || app.revoked_at) {
      res.status(400).json({
        error: 'invalid_client',
        error_description: 'OAuth client is invalid',
      });
      return;
    }

    if (app.client_type !== 'public') {
      res.status(400).json({
        error: 'invalid_client',
        error_description: 'Device authorization requires a public OAuth client',
      });
      return;
    }

    if (!assertRequestedScopesAllowed(app, scopes)) {
      res.status(400).json({
        error: 'invalid_scope',
        error_description: 'Requested scope is not allowed for this OAuth app',
      });
      return;
    }

    await cleanupExpiredOAuthFlowArtifacts();

    const deviceCode = generateDeviceCode();
    const userCode = await generateUniqueUserCode();
    await pool.query<never>(
      `INSERT INTO oauth_device_codes (
         device_code_hash, user_code_hash, client_id, workspace_id, scopes,
         poll_interval_seconds, expires_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        hashOAuthToken(deviceCode),
        hashOAuthToken(normalizeUserCode(userCode)),
        app.client_id,
        app.workspace_id,
        scopes,
        DEVICE_CODE_DEFAULT_INTERVAL_SECONDS,
        new Date(Date.now() + DEVICE_CODE_TTL_MS),
      ],
    );

    const verificationUri = absoluteUrl(req, '/oauth/device/verify');
    const verificationUriComplete = new URL(verificationUri);
    verificationUriComplete.searchParams.set('user_code', userCode);

    res.status(200).json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verificationUri,
      verification_uri_complete: verificationUriComplete.toString(),
      expires_in: Math.floor(DEVICE_CODE_TTL_MS / 1000),
      interval: DEVICE_CODE_DEFAULT_INTERVAL_SECONDS,
    });
  } catch (error) {
    next(error);
  }
});

router.get('/device/verify', async (req, res, next) => {
  try {
    const parsed = deviceVerifyQuerySchema.parse(req.query);
    const normalizedUserCode = normalizeUserCode(parsed.user_code);

    if (!normalizedUserCode) {
      renderDeviceCodeEntry(res, '');
      return;
    }

    const session = await getValidSession(req);
    if (!session) {
      redirectToDeviceLogin(res, parsed.user_code);
      return;
    }

    await renderDeviceApprovalOrReject(req, res, normalizedUserCode);
  } catch (error) {
    next(error);
  }
});

router.post('/device/verify', async (req, res, next) => {
  try {
    const parsed = deviceVerifyBodySchema.parse(req.body);
    const session = await getValidSession(req);
    const normalizedUserCode = normalizeUserCode(parsed.user_code);

    if (!session) {
      res.status(401).send('Login required');
      return;
    }

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query<never>('BEGIN');
      transactionOpen = true;
      const userCodeHash = hashOAuthToken(normalizedUserCode);
      const codeResult = await client.query(
        `SELECT id, client_id, workspace_id, scopes, csrf_token_hash,
                verification_session_hash, verification_user_id, expires_at,
                approved_at, denied_at, consumed_at, verification_attempt_count,
                verification_locked_until
         FROM oauth_device_codes
         WHERE user_code_hash = $1
         FOR UPDATE`,
        [userCodeHash],
      );
      const deviceCode = codeResult.rows[0];

      if (!deviceCode) {
        const locked = await recordDeviceVerificationAttempt(client, userCodeHash);
        await client.query<never>('COMMIT');
        transactionOpen = false;
        if (locked) {
          res.status(429).send('Too many verification attempts. Please try again later.');
          return;
        }
        res.status(400).send('Device code is invalid or expired');
        return;
      }

      const attemptLocked = await recordDeviceVerificationAttempt(
        client,
        userCodeHash,
        deviceCode.client_id,
      );
      if (attemptLocked || isVerificationLocked(deviceCode.verification_locked_until)) {
        await client.query<never>('ROLLBACK');
        transactionOpen = false;
        res.status(429).send('Too many verification attempts. Please try again later.');
        return;
      }

      if (new Date(deviceCode.expires_at).getTime() <= Date.now()) {
        await incrementDeviceVerificationAttempts(client, deviceCode.id);
        await client.query<never>('COMMIT');
        transactionOpen = false;
        res.status(400).send('Device code is invalid or expired');
        return;
      }

      if (deviceCode.approved_at || deviceCode.denied_at || deviceCode.consumed_at) {
        await client.query<never>('ROLLBACK');
        transactionOpen = false;
        res.status(400).send('Device code has already been completed');
        return;
      }

      if (
        deviceCode.csrf_token_hash !== hashOAuthToken(parsed.csrf_token) ||
        deviceCode.verification_session_hash !== hashOAuthToken(session.sessionId) ||
        deviceCode.verification_user_id !== session.userId
      ) {
        await incrementDeviceVerificationAttempts(client, deviceCode.id);
        await client.query<never>('COMMIT');
        transactionOpen = false;
        res.status(403).send('Invalid device verification CSRF token');
        return;
      }

      if (!(await membershipExists(client, session.userId, deviceCode.workspace_id))) {
        await client.query<never>('ROLLBACK');
        transactionOpen = false;
        res.status(403).send('You do not have access to this OAuth app workspace');
        return;
      }

      if (parsed.decision === 'deny') {
        await client.query<never>(
          `UPDATE oauth_device_codes
           SET denied_at = NOW(), verification_attempt_count = 0
           WHERE id = $1`,
          [deviceCode.id],
        );
        await client.query<never>('COMMIT');
        transactionOpen = false;
        renderDeviceComplete(res, 'Device login denied.');
        return;
      }

      await client.query<never>(
        `UPDATE oauth_device_codes
         SET approved_user_id = $1,
             approved_at = NOW(),
             verification_attempt_count = 0,
             verification_locked_until = NULL
         WHERE id = $2`,
        [session.userId, deviceCode.id],
      );
      await client.query<never>('COMMIT');
      transactionOpen = false;

      renderDeviceComplete(res, 'Device login approved. You can return to your terminal.');
    } catch (error) {
      if (transactionOpen) {
        await client.query<never>('ROLLBACK');
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

router.get('/authorize', async (req, res, next) => {
  try {
    const parsed = authorizeQuerySchema.parse(req.query);
    const app = await findOAuthApp(parsed.client_id);
    const scopes = parseScopes(parsed.scope);

    if (!app || app.revoked_at) {
      res.status(400).send('Invalid OAuth client');
      return;
    }

    if (!app.redirect_uris.includes(parsed.redirect_uri)) {
      res.status(400).send('Invalid redirect URI');
      return;
    }

    if (!assertRequestedScopesAllowed(app, scopes)) {
      res.status(400).send('Requested scope is not allowed for this OAuth app');
      return;
    }

    const requestId = await persistAuthorizationRequest({
      clientId: parsed.client_id,
      redirectUri: parsed.redirect_uri,
      state: parsed.state,
      scopes,
      codeChallenge: parsed.code_challenge,
      csrfToken: generateCsrfToken(),
    });

    const session = await getValidSession(req);
    if (!session) {
      redirectToLogin(res, requestId);
      return;
    }

    await renderConsentOrReject(req, res, requestId);
  } catch (error) {
    next(error);
  }
});

router.get('/authorize/resume', async (req, res, next) => {
  try {
    const parsed = resumeQuerySchema.parse(req.query);
    const session = await getValidSession(req);
    if (!session) {
      redirectToLogin(res, parsed.request_id);
      return;
    }

    await renderConsentOrReject(req, res, parsed.request_id);
  } catch (error) {
    next(error);
  }
});

router.post('/authorize/consent', async (req, res, next) => {
  try {
    const parsed = consentBodySchema.parse(req.body);
    const session = await getValidSession(req);

    if (!session) {
      res.status(401).send('Login required');
      return;
    }

    const authRequest = await loadAuthorizationRequest(parsed.request_id);
    if (!authRequest) {
      res.status(400).send('Authorization request is invalid or expired');
      return;
    }

    if (hashOAuthToken(parsed.csrf_token) !== authRequest.csrf_token_hash) {
      res.status(403).send('Invalid consent CSRF token');
      return;
    }

    if (
      authRequest.consent_session_hash !== hashOAuthToken(session.sessionId) ||
      authRequest.consent_user_id !== session.userId
    ) {
      res
        .status(403)
        .send('Consent session does not match this authorization request');
      return;
    }

    const app = await findOAuthApp(authRequest.client_id);
    if (!app || app.revoked_at) {
      redirectWithOAuthError(
        res,
        authRequest.redirect_uri,
        'invalid_request',
        authRequest.state,
      );
      return;
    }

    if (!(await userHasWorkspaceMembership(session.userId, app.workspace_id))) {
      res
        .status(403)
        .send('You do not have access to this OAuth app workspace');
      return;
    }

    const client = await pool.connect();
    let transactionOpen = false;
    try {
      await client.query<never>('BEGIN');
      transactionOpen = true;
      const consumeResult = await client.query<{ id: string }>(
        `UPDATE oauth_authorization_requests
         SET consumed_at = NOW()
         WHERE id = $1 AND expires_at > NOW() AND consumed_at IS NULL
         RETURNING id`,
        [parsed.request_id],
      );

      if (!consumeResult.rows[0]) {
        await client.query<never>('ROLLBACK');
        transactionOpen = false;
        res.status(400).send('Authorization request is invalid or expired');
        return;
      }

      if (parsed.decision === 'deny') {
        await client.query<never>('COMMIT');
        transactionOpen = false;
        redirectWithOAuthError(
          res,
          authRequest.redirect_uri,
          'access_denied',
          authRequest.state,
        );
        return;
      }

      const code = generateAuthorizationCode();
      await cleanupExpiredOAuthFlowArtifacts(client);
      await client.query<never>(
        `INSERT INTO oauth_authorization_codes (
           code_hash, client_id, user_id, workspace_id, redirect_uri, scopes,
           code_challenge, code_challenge_method, expires_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'S256', $8)`,
        [
          hashOAuthToken(code),
          authRequest.client_id,
          session.userId,
          app.workspace_id,
          authRequest.redirect_uri,
          authRequest.scopes,
          authRequest.code_challenge,
          new Date(Date.now() + AUTHORIZATION_CODE_TTL_MS),
        ],
      );
      await client.query<never>('COMMIT');
      transactionOpen = false;

      const redirectUrl = new URL(authRequest.redirect_uri);
      redirectUrl.searchParams.set('code', code);
      redirectUrl.searchParams.set('state', authRequest.state);
      res.redirect(302, redirectUrl.toString());
    } catch (error) {
      if (transactionOpen) {
        await client.query<never>('ROLLBACK');
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

router.post('/token', async (req, res, next) => {
  try {
    const parsed = tokenBodySchema.parse(req.body);
    const app = await findOAuthApp(parsed.client_id);

    if (parsed.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      if (!app) {
        throw invalidGrant('OAuth client is invalid');
      }

      if (app.revoked_at) {
        throw invalidGrant('OAuth app has been revoked');
      }

      if (app.client_type !== 'public') {
        throw invalidGrant('Device authorization requires a public OAuth client');
      }

      if (!(await validateTokenEndpointClientAuthentication(app, parsed.client_secret))) {
        throw invalidGrant('OAuth client is invalid');
      }

      await exchangeDeviceCode(res, parsed, app);
      return;
    }

    if (!app || !(await validateTokenEndpointClientAuthentication(app, parsed.client_secret))) {
      throw invalidGrant('OAuth client is invalid');
    }

    if (app.revoked_at) {
      throw invalidGrant('OAuth app has been revoked');
    }

    if (parsed.grant_type === 'refresh_token') {
      await exchangeRefreshToken(res, parsed, app);
      return;
    }

    const client = await pool.connect();
    try {
      await client.query<never>('BEGIN');
      const codeResult = await client.query(
        `SELECT id, client_id, user_id, workspace_id, redirect_uri, scopes,
                code_challenge, expires_at, consumed_at
         FROM oauth_authorization_codes
         WHERE code_hash = $1
         FOR UPDATE`,
        [hashOAuthToken(parsed.code)],
      );
      const code = codeResult.rows[0];

      if (
        !code ||
        code.client_id !== parsed.client_id ||
        code.redirect_uri !== parsed.redirect_uri
      ) {
        await client.query<never>('ROLLBACK');
        throw invalidGrant('Authorization code is invalid');
      }

      if (code.consumed_at) {
        await client.query<never>('ROLLBACK');
        throw invalidGrant('Authorization code has already been used');
      }

      if (new Date(code.expires_at).getTime() <= Date.now()) {
        await client.query<never>('ROLLBACK');
        throw invalidGrant('Authorization code has expired');
      }

      const expectedChallenge = sha256Base64Url(parsed.code_verifier);
      if (expectedChallenge !== code.code_challenge) {
        await client.query<never>(
          `UPDATE oauth_authorization_codes
           SET consumed_at = NOW()
           WHERE id = $1`,
          [code.id],
        );
        await client.query<never>('COMMIT');
        throw invalidGrant('PKCE verifier is invalid');
      }

      if (!(await membershipExists(client, code.user_id, code.workspace_id))) {
        await client.query<never>('ROLLBACK');
        throw invalidGrant('Workspace membership is no longer valid');
      }

      const tokenPair = await issueTokenPair(client, {
        oauthAppId: app.id,
        clientId: parsed.client_id,
        issuedClientType: app.client_type,
        userId: code.user_id,
        workspaceId: code.workspace_id,
        scopes: code.scopes ?? [],
      });

      await client.query<never>(
        `UPDATE oauth_authorization_codes
         SET consumed_at = NOW()
         WHERE id = $1`,
        [code.id],
      );
      await client.query<never>('COMMIT');

      res.json({
        access_token: tokenPair.accessToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        scope: (code.scopes ?? []).join(' '),
        refresh_token: tokenPair.refreshToken,
        refresh_token_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
        token_id: tokenPair.accessTokenId,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        await client.query<never>('ROLLBACK');
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    next(error);
  }
});

async function exchangeRefreshToken(
  res: Response,
  parsed: z.infer<typeof refreshTokenBodySchema>,
  app: OAuthApp,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');
    const refreshResult = await client.query(
      `SELECT id, family_id, client_id, issued_client_type, user_id, workspace_id, scopes,
              expires_at, consumed_at, revoked_at
       FROM oauth_refresh_tokens
       WHERE token_hash = $1
       FOR UPDATE`,
      [hashOAuthToken(parsed.refresh_token)],
    );
    const refreshToken = refreshResult.rows[0];

    if (!refreshToken || refreshToken.client_id !== parsed.client_id) {
      await client.query<never>('ROLLBACK');
      throw invalidGrant('Refresh token is invalid');
    }

    if (refreshToken.issued_client_type !== app.client_type) {
      await client.query<never>('ROLLBACK');
      throw invalidGrant('Refresh token client policy no longer matches the OAuth app');
    }

    if (refreshToken.consumed_at) {
      await revokeRefreshTokenFamily(client, refreshToken.family_id);
      await client.query<never>('COMMIT');
      throw invalidGrant('Refresh token has already been used');
    }

    if (refreshToken.revoked_at) {
      await client.query<never>('ROLLBACK');
      throw invalidGrant('Refresh token has been revoked');
    }

    if (new Date(refreshToken.expires_at).getTime() <= Date.now()) {
      await client.query<never>('ROLLBACK');
      throw invalidGrant('Refresh token has expired');
    }

    if (
      !(await membershipExists(
        client,
        refreshToken.user_id,
        refreshToken.workspace_id,
      ))
    ) {
      await client.query<never>('ROLLBACK');
      throw invalidGrant('Workspace membership is no longer valid');
    }

    const tokenPair = await issueTokenPair(client, {
      oauthAppId: app.id,
      clientId: parsed.client_id,
      issuedClientType: refreshToken.issued_client_type,
      userId: refreshToken.user_id,
      workspaceId: refreshToken.workspace_id,
      scopes: refreshToken.scopes ?? [],
      refreshFamilyId: refreshToken.family_id,
      parentRefreshTokenId: refreshToken.id,
    });

    await client.query<never>(
      `UPDATE oauth_refresh_tokens
       SET consumed_at = NOW()
       WHERE id = $1`,
      [refreshToken.id],
    );
    await client.query<never>('COMMIT');

    res.json({
      access_token: tokenPair.accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      scope: (refreshToken.scopes ?? []).join(' '),
      refresh_token: tokenPair.refreshToken,
      refresh_token_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
      token_id: tokenPair.accessTokenId,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) {
      await client.query<never>('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function exchangeDeviceCode(
  res: Response,
  parsed: z.infer<typeof deviceTokenBodySchema>,
  app: OAuthApp,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');
    const deviceResult = await client.query(
      `SELECT id, client_id, approved_user_id, workspace_id, scopes,
              poll_interval_seconds, last_poll_at, expires_at, approved_at,
              denied_at, consumed_at
       FROM oauth_device_codes
       WHERE device_code_hash = $1
       FOR UPDATE`,
      [hashOAuthToken(parsed.device_code)],
    );
    const deviceCode = deviceResult.rows[0];

    if (!deviceCode || deviceCode.client_id !== parsed.client_id) {
      await client.query<never>('ROLLBACK');
      sendOAuthTokenError(res, 'invalid_grant', 'Device code is invalid');
      return;
    }

    if (deviceCode.consumed_at) {
      await client.query<never>('ROLLBACK');
      sendOAuthTokenError(res, 'invalid_grant', 'Device code has already been used');
      return;
    }

    if (new Date(deviceCode.expires_at).getTime() <= Date.now()) {
      await client.query<never>('ROLLBACK');
      sendOAuthTokenError(res, 'expired_token', 'Device code has expired');
      return;
    }

    if (deviceCode.denied_at) {
      await client.query<never>('ROLLBACK');
      sendOAuthTokenError(res, 'access_denied', 'Device authorization was denied');
      return;
    }

    const now = Date.now();
    const lastPollAt = deviceCode.last_poll_at
      ? new Date(deviceCode.last_poll_at).getTime()
      : null;
    const pollIntervalMs = Number(deviceCode.poll_interval_seconds) * 1000;
    if (lastPollAt !== null && now - lastPollAt < pollIntervalMs) {
      const nextInterval = Number(deviceCode.poll_interval_seconds) + 5;
      await client.query<never>(
        `UPDATE oauth_device_codes
         SET poll_interval_seconds = $1,
             last_poll_at = NOW()
         WHERE id = $2`,
        [nextInterval, deviceCode.id],
      );
      await client.query<never>('COMMIT');
      sendOAuthTokenError(res, 'slow_down', 'Polling interval is too fast', {
        interval: nextInterval,
      });
      return;
    }

    await client.query<never>(
      `UPDATE oauth_device_codes
       SET last_poll_at = NOW()
       WHERE id = $1`,
      [deviceCode.id],
    );

    if (!deviceCode.approved_at || !deviceCode.approved_user_id) {
      await client.query<never>('COMMIT');
      sendOAuthTokenError(res, 'authorization_pending', 'Device authorization is pending', {
        interval: Number(deviceCode.poll_interval_seconds),
      });
      return;
    }

    if (!(await membershipExists(client, deviceCode.approved_user_id, deviceCode.workspace_id))) {
      await client.query<never>('ROLLBACK');
      sendOAuthTokenError(res, 'invalid_grant', 'Workspace membership is no longer valid');
      return;
    }

    const tokenPair = await issueTokenPair(client, {
      oauthAppId: app.id,
      clientId: parsed.client_id,
      issuedClientType: 'public',
      userId: deviceCode.approved_user_id,
      workspaceId: deviceCode.workspace_id,
      scopes: deviceCode.scopes ?? [],
    });

    await client.query<never>(
      `UPDATE oauth_device_codes
       SET consumed_at = NOW()
       WHERE id = $1`,
      [deviceCode.id],
    );
    await client.query<never>('COMMIT');

    res.json({
      access_token: tokenPair.accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      scope: (deviceCode.scopes ?? []).join(' '),
      refresh_token: tokenPair.refreshToken,
      refresh_token_expires_in: Math.floor(REFRESH_TOKEN_TTL_MS / 1000),
      token_id: tokenPair.accessTokenId,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) {
      await client.query<never>('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }
}

function sendOAuthTokenError(
  res: Response,
  error: string,
  description: string,
  extra: Record<string, unknown> = {},
): void {
  res.status(400).json({
    error,
    error_description: description,
    ...extra,
  });
}

router.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    _next: (error?: unknown) => void,
  ) => {
    if (error instanceof ApiError) {
      res.status(error.status).json({
        error: error.code,
        error_description: error.message,
      });
      return;
    }

    if (error instanceof z.ZodError) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'OAuth request is invalid',
      });
      return;
    }

    console.error('OAuth route error:', error);
    res.status(500).json({
      error: 'server_error',
      error_description: 'OAuth request failed',
    });
  },
);

type AuthorizationRequestInput = {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  codeChallenge: string;
  csrfToken: string;
};

async function persistAuthorizationRequest(
  input: AuthorizationRequestInput,
): Promise<string> {
  await cleanupExpiredOAuthFlowArtifacts();
  const result = await pool.query<{ id: string }>(
    `INSERT INTO oauth_authorization_requests (
       client_id, redirect_uri, state, scopes, code_challenge, code_challenge_method,
       csrf_token_hash, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, 'S256', $6, $7)
     RETURNING id`,
    [
      input.clientId,
      input.redirectUri,
      input.state,
      input.scopes,
      input.codeChallenge,
      hashOAuthToken(input.csrfToken),
      new Date(Date.now() + AUTHORIZATION_REQUEST_TTL_MS),
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error('Failed to persist OAuth authorization request');
  }

  return row.id;
}

async function loadAuthorizationRequest(requestId: string) {
  const result = await pool.query(
    `SELECT id, client_id, redirect_uri, state, scopes, code_challenge,
            csrf_token_hash, consent_session_hash, consent_user_id, expires_at, consumed_at
     FROM oauth_authorization_requests
     WHERE id = $1 AND expires_at > NOW() AND consumed_at IS NULL`,
    [requestId],
  );

  return result.rows[0] ?? null;
}

async function renderConsentOrReject(
  req: Request,
  res: Response,
  requestId: string,
): Promise<void> {
  const session = await getValidSession(req);
  const authRequest = await loadAuthorizationRequest(requestId);

  if (!session) {
    redirectToLogin(res, requestId);
    return;
  }

  if (!authRequest) {
    res.status(400).send('Authorization request is invalid or expired');
    return;
  }

  const app = await findOAuthApp(authRequest.client_id);
  if (!app || app.revoked_at) {
    res.status(400).send('OAuth app is invalid');
    return;
  }

  if (!(await userHasWorkspaceMembership(session.userId, app.workspace_id))) {
    res.status(403).send('You do not have access to this OAuth app workspace');
    return;
  }

  const csrfToken = generateCsrfToken();
  await pool.query<never>(
    `UPDATE oauth_authorization_requests
     SET csrf_token_hash = $1,
         consent_session_hash = $2,
         consent_user_id = $3
     WHERE id = $4`,
    [
      hashOAuthToken(csrfToken),
      hashOAuthToken(session.sessionId),
      session.userId,
      requestId,
    ],
  );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    renderConsentHtml({
      appName: app.name,
      redirectUri: authRequest.redirect_uri,
      scopes: authRequest.scopes ?? [],
      requestId,
      csrfToken,
    }),
  );
}

function redirectToLogin(res: Response, requestId: string): void {
  const returnTo = `/oauth/authorize/resume?request_id=${encodeURIComponent(requestId)}`;
  res.redirect(302, `/login?returnTo=${encodeURIComponent(returnTo)}`);
}

function redirectToDeviceLogin(res: Response, userCode: string): void {
  const returnTo = `/oauth/device/verify?user_code=${encodeURIComponent(userCode)}`;
  res.redirect(302, `/login?returnTo=${encodeURIComponent(returnTo)}`);
}

function redirectWithOAuthError(
  res: Response,
  redirectUri: string,
  error: string,
  state: string,
): void {
  const redirectUrl = new URL(redirectUri);
  redirectUrl.searchParams.set('error', error);
  redirectUrl.searchParams.set('state', state);
  res.redirect(302, redirectUrl.toString());
}

function invalidGrant(message: string): ApiError {
  return new ApiError('invalid_grant', message);
}

async function renderDeviceApprovalOrReject(
  req: Request,
  res: Response,
  normalizedUserCode: string,
): Promise<void> {
  const session = await getValidSession(req);
  if (!session) {
    redirectToDeviceLogin(res, normalizedUserCode);
    return;
  }

  const userCodeHash = hashOAuthToken(normalizedUserCode);
  const client = await pool.connect();
  let transactionOpen = false;
  let deviceCode;
  try {
    await client.query<never>('BEGIN');
    transactionOpen = true;
    const result = await client.query(
      `SELECT id, client_id, workspace_id, scopes, expires_at, approved_at, denied_at, consumed_at
       FROM oauth_device_codes
       WHERE user_code_hash = $1
       FOR UPDATE`,
      [userCodeHash],
    );
    deviceCode = result.rows[0];

    if (!deviceCode || new Date(deviceCode.expires_at).getTime() <= Date.now()) {
      const locked = await recordDeviceVerificationAttempt(
        client,
        userCodeHash,
        deviceCode?.client_id,
      );
      await client.query<never>('COMMIT');
      transactionOpen = false;
      if (locked) {
        renderDeviceRateLimit(res);
        return;
      }
      renderDeviceCodeEntry(res, normalizedUserCode, 'Device code is invalid or expired.');
      return;
    }

    const attemptLocked = await isDeviceVerificationAttemptLocked(
      client,
      userCodeHash,
      deviceCode.client_id,
    );
    if (attemptLocked || isVerificationLocked(deviceCode.verification_locked_until)) {
      await client.query<never>('COMMIT');
      transactionOpen = false;
      renderDeviceRateLimit(res);
      return;
    }

    await client.query<never>('COMMIT');
    transactionOpen = false;
  } catch (error) {
    if (transactionOpen) {
      await client.query<never>('ROLLBACK');
    }
    throw error;
  } finally {
    client.release();
  }

  if (deviceCode.approved_at || deviceCode.consumed_at) {
    renderDeviceComplete(res, 'Device login has already been approved.');
    return;
  }

  if (deviceCode.denied_at) {
    renderDeviceComplete(res, 'Device login has already been denied.');
    return;
  }

  const app = await findOAuthApp(deviceCode.client_id);
  if (!app || app.revoked_at) {
    renderDeviceCodeEntry(res, normalizedUserCode, 'OAuth app is invalid.');
    return;
  }

  if (!(await userHasWorkspaceMembership(session.userId, app.workspace_id))) {
    res.status(403).send('You do not have access to this OAuth app workspace');
    return;
  }

  const csrfToken = generateCsrfToken();
  await pool.query<never>(
    `UPDATE oauth_device_codes
     SET csrf_token_hash = $1,
         verification_session_hash = $2,
         verification_user_id = $3
     WHERE id = $4`,
    [
      hashOAuthToken(csrfToken),
      hashOAuthToken(session.sessionId),
      session.userId,
      deviceCode.id,
    ],
  );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    renderDeviceApprovalHtml({
      appName: app.name,
      scopes: deviceCode.scopes ?? [],
      userCode: formatUserCode(normalizedUserCode),
      csrfToken,
    }),
  );
}

function renderDeviceCodeEntry(
  res: Response,
  userCode: string,
  errorMessage = '',
): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(renderDeviceEntryHtml(formatUserCode(userCode), errorMessage));
}

function renderDeviceComplete(res: Response, message: string): void {
  const escapedMessage = escapeHtml(message);

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Device login</title>
    ${renderOAuthDeviceStyles()}
  </head>
  <body>
    <main class="oauth-page" aria-labelledby="device-complete-title">
      <section class="oauth-card">
        <div class="brand" aria-label="Ship">
          <div class="brand-mark" aria-hidden="true">S</div>
          <span>Ship</span>
        </div>
        <div class="panel">
          <div class="status-bar">
            <span class="status-label"><span class="status-dot" aria-hidden="true"></span> Device authorization</span>
            <span class="status-value">Complete</span>
          </div>
          <div class="content">
            <div class="app-lockup">
              <div class="app-avatar" aria-hidden="true">D</div>
              <div>
                <p class="eyebrow">Device flow</p>
                <h1 id="device-complete-title" class="oauth-title">Device login</h1>
                <p class="summary">${escapedMessage}</p>
              </div>
            </div>
          </div>
        </div>
      </section>
    </main>
  </body>
</html>`);
}

function renderDeviceRateLimit(res: Response): void {
  res.status(429);
  renderDeviceCodeEntry(
    res,
    '',
    'Too many verification attempts. Please try again later.',
  );
}

function isVerificationLocked(lockedUntil: unknown): boolean {
  return Boolean(lockedUntil && new Date(String(lockedUntil)).getTime() > Date.now());
}

async function isDeviceVerificationAttemptLocked(
  client: Pick<typeof pool, 'query'>,
  userCodeHash: string,
  clientId?: string | null,
): Promise<boolean> {
  const result = await client.query(
    `SELECT locked_until
     FROM oauth_device_verification_attempts
     WHERE user_code_hash = $1 AND client_id = $2`,
    [userCodeHash, clientId ?? ''],
  );
  return isVerificationLocked(result.rows[0]?.locked_until);
}

async function recordDeviceVerificationAttempt(
  client: Pick<typeof pool, 'query'>,
  userCodeHash: string,
  clientId?: string | null,
): Promise<boolean> {
  const attemptClientId = clientId ?? '';
  const locked = await isDeviceVerificationAttemptLocked(
    client,
    userCodeHash,
    attemptClientId,
  );
  if (locked) {
    return true;
  }

  await client.query<never>(
    `INSERT INTO oauth_device_verification_attempts (
       user_code_hash, client_id, attempt_count, locked_until
     )
     VALUES (
       $1,
       $2,
       1,
       NULL
     )
     ON CONFLICT (user_code_hash, client_id) DO UPDATE
     SET attempt_count = oauth_device_verification_attempts.attempt_count + 1,
         locked_until = CASE
           WHEN oauth_device_verification_attempts.attempt_count + 1 >= $3
           THEN NOW() + ($4::text || ' minutes')::interval
           ELSE oauth_device_verification_attempts.locked_until
         END,
         updated_at = NOW()`,
    [
      userCodeHash,
      attemptClientId,
      DEVICE_VERIFICATION_ATTEMPT_LIMIT,
      DEVICE_VERIFICATION_LOCK_MINUTES,
    ],
  );

  return false;
}

async function incrementDeviceVerificationAttempts(
  client: Pick<typeof pool, 'query'>,
  deviceCodeId: string,
): Promise<void> {
  await client.query<never>(
    `UPDATE oauth_device_codes
     SET verification_attempt_count = verification_attempt_count + 1,
         verification_locked_until = CASE
           WHEN verification_attempt_count + 1 >= $2
           THEN NOW() + ($3::text || ' minutes')::interval
           ELSE verification_locked_until
         END
     WHERE id = $1`,
    [
      deviceCodeId,
      DEVICE_VERIFICATION_ATTEMPT_LIMIT,
      DEVICE_VERIFICATION_LOCK_MINUTES,
    ],
  );
}

async function generateUniqueUserCode(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const userCode = generateUserCode();
    const existing = await pool.query(
      `SELECT id
       FROM oauth_device_codes
       WHERE user_code_hash = $1 AND expires_at > NOW()`,
      [hashOAuthToken(normalizeUserCode(userCode))],
    );

    if (!existing.rows[0]) {
      return userCode;
    }
  }

  throw new Error('Failed to generate unique OAuth user code');
}

function normalizeUserCode(userCode: string): string {
  return userCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function formatUserCode(userCode: string): string {
  const normalized = normalizeUserCode(userCode);
  if (normalized.length <= 4) {
    return normalized;
  }

  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`;
}

function absoluteUrl(req: Request, path: string): string {
  const forwardedProto = req.headers['x-forwarded-proto'];
  const protocol = typeof forwardedProto === 'string' ? forwardedProto.split(',')[0] : req.protocol;
  return `${protocol}://${req.get('host')}${path}`;
}

async function membershipExists(
  client: Pick<typeof pool, 'query'>,
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const result = await client.query(
    `SELECT id
     FROM workspace_memberships
     WHERE user_id = $1 AND workspace_id = $2`,
    [userId, workspaceId],
  );

  return Boolean(result.rows[0]);
}

type IssueTokenPairInput = {
  oauthAppId: string;
  clientId: string;
  issuedClientType: OAuthClientType;
  userId: string;
  workspaceId: string;
  scopes: string[];
  refreshFamilyId?: string;
  parentRefreshTokenId?: string;
};

async function issueTokenPair(
  client: Pick<typeof pool, 'query'>,
  input: IssueTokenPairInput,
): Promise<{
  accessToken: string;
  refreshToken: string;
  accessTokenId: string;
}> {
  const accessToken = generateAccessToken();
  const refreshToken = generateRefreshToken();
  const accessResult = await client.query<{ id: string }>(
    `INSERT INTO oauth_access_tokens (
       token_hash, oauth_app_id, client_id, user_id, workspace_id, scopes, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [
      hashOAuthToken(accessToken),
      input.oauthAppId,
      input.clientId,
      input.userId,
      input.workspaceId,
      input.scopes,
      new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000),
    ],
  );

  await client.query<never>(
    `INSERT INTO oauth_refresh_tokens (
       token_hash, family_id, parent_token_id, client_id, issued_client_type, user_id, workspace_id,
       scopes, expires_at
     )
     VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, $4, $5, $6, $7, $8, $9)`,
    [
      hashOAuthToken(refreshToken),
      input.refreshFamilyId ?? null,
      input.parentRefreshTokenId ?? null,
      input.clientId,
      input.issuedClientType,
      input.userId,
      input.workspaceId,
      input.scopes,
      new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    ],
  );

  const accessTokenId = accessResult.rows[0]?.id;
  if (!accessTokenId) {
    throw new Error('Failed to issue OAuth access token');
  }

  return { accessToken, refreshToken, accessTokenId };
}

async function validateTokenEndpointClientAuthentication(
  app: OAuthApp,
  clientSecret: string | undefined,
): Promise<boolean> {
  if (app.client_type === 'confidential') {
    if (!clientSecret || !app.client_secret_hash) {
      return false;
    }

    const verification = await verifyOAuthClientSecret(clientSecret, app.client_secret_hash);
    if (verification.valid && verification.needsRehash) {
      await pool.query<never>(
        `UPDATE oauth_apps
         SET client_secret_hash = $1, updated_at = NOW()
         WHERE id = $2 AND client_secret_hash = $3`,
        [hashOAuthClientSecret(clientSecret), app.id, app.client_secret_hash],
      );
    }

    return verification.valid;
  }

  return clientSecret === undefined;
}

async function revokeRefreshTokenFamily(
  client: Pick<typeof pool, 'query'>,
  familyId: string,
): Promise<void> {
  await client.query<never>(
    `UPDATE oauth_refresh_tokens
     SET revoked_at = COALESCE(revoked_at, NOW())
     WHERE family_id = $1`,
    [familyId],
  );
}

function renderConsentHtml(input: {
  appName: string;
  redirectUri: string;
  scopes: string[];
  requestId: string;
  csrfToken: string;
}): string {
  const appName = escapeHtml(input.appName);
  const appInitial = escapeHtml(appInitialFor(input.appName));
  const redirectHost = escapeHtml(formatRedirectHost(input.redirectUri));
  const fullRedirectUri = escapeHtml(input.redirectUri);
  const scopeCount = input.scopes.length;
  const accessTone = requestedAccessTone(input.scopes);
  const scopes = renderConsentScopes(input.scopes);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${appName}</title>
    <style>
      :root {
        color-scheme: dark;
        --background: #0d0d0d;
        --panel: #161616;
        --panel-strong: #1f1f1f;
        --border: #2b2b2b;
        --border-strong: #3a3a3a;
        --foreground: #f5f5f5;
        --muted: #a3a3a3;
        --muted-strong: #d4d4d4;
        --accent: #005ea2;
        --accent-hover: #0b70ba;
        --accent-soft: rgba(0, 94, 162, 0.16);
        --danger-soft: rgba(239, 68, 68, 0.13);
        --danger-border: rgba(239, 68, 68, 0.26);
        --danger-text: #fca5a5;
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        min-height: 100%;
      }

      body {
        margin: 0;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: var(--background);
        color: var(--foreground);
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
      }

      button {
        font: inherit;
      }

      :focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 3px;
      }

      .page {
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 40px 20px;
      }

      .consent-card {
        width: min(100%, 432px);
      }

      .brand {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        margin-bottom: 24px;
        color: var(--muted-strong);
        font-size: 14px;
        font-weight: 600;
        letter-spacing: 0;
      }

      .brand-mark {
        width: 34px;
        height: 34px;
        display: grid;
        place-items: center;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: #111;
        color: var(--foreground);
        font-weight: 700;
      }

      .panel {
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel);
        box-shadow: 0 24px 70px rgba(0, 0, 0, 0.42);
        overflow: hidden;
      }

      .status-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        border-bottom: 1px solid var(--border);
        background: #121212;
        padding: 14px 18px;
        color: var(--muted);
        font-size: 12px;
      }

      .status-label {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }

      .status-dot {
        width: 8px;
        height: 8px;
        flex: 0 0 auto;
        border-radius: 999px;
        background: #31c48d;
        box-shadow: 0 0 0 4px rgba(49, 196, 141, 0.12);
      }

      .status-value {
        color: var(--muted-strong);
        font-weight: 600;
        white-space: nowrap;
      }

      .content {
        padding: 28px;
      }

      .app-lockup {
        display: flex;
        align-items: flex-start;
        gap: 16px;
      }

      .app-avatar {
        width: 54px;
        height: 54px;
        display: grid;
        place-items: center;
        flex: 0 0 auto;
        border: 1px solid rgba(0, 94, 162, 0.36);
        border-radius: 8px;
        background: var(--accent-soft);
        color: #d8efff;
        font-size: 22px;
        font-weight: 700;
      }

      .eyebrow {
        margin: 1px 0 7px;
        color: var(--muted);
        font-size: 12px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }

      h1 {
        margin: 0;
        color: var(--foreground);
        font-size: 25px;
        line-height: 1.16;
        font-weight: 650;
        letter-spacing: 0;
      }

      .summary {
        margin: 12px 0 0;
        color: var(--muted);
        font-size: 14px;
        line-height: 1.55;
      }

      .metadata {
        display: grid;
        gap: 10px;
        margin-top: 24px;
        padding: 14px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: #111;
      }

      .metadata-row {
        display: flex;
        justify-content: space-between;
        gap: 18px;
        color: var(--muted);
        font-size: 13px;
      }

      .metadata-row span:last-child {
        min-width: 0;
        color: var(--muted-strong);
        font-weight: 600;
        text-align: right;
        overflow-wrap: anywhere;
      }

      .permission-panel {
        margin-top: 16px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-strong);
      }

      .permission-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
        padding: 16px;
        border-bottom: 1px solid var(--border);
      }

      .permission-title {
        margin: 0;
        color: var(--foreground);
        font-size: 14px;
        font-weight: 650;
      }

      .permission-copy {
        margin: 4px 0 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .scope-count {
        flex: 0 0 auto;
        border: 1px solid var(--border-strong);
        border-radius: 999px;
        padding: 4px 9px;
        color: var(--muted-strong);
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
      }

      .scope-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }

      .scope-item {
        display: flex;
        gap: 12px;
        padding: 14px 16px;
      }

      .scope-item + .scope-item {
        border-top: 1px solid var(--border);
      }

      .scope-icon {
        width: 30px;
        height: 30px;
        display: grid;
        place-items: center;
        flex: 0 0 auto;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.04);
        color: #9dd5ff;
        font-size: 15px;
        font-weight: 700;
      }

      .scope-name-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }

      .scope-name {
        color: var(--foreground);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 13px;
        font-weight: 650;
      }

      .scope-action {
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.06);
        padding: 2px 7px;
        color: var(--muted-strong);
        font-size: 11px;
        font-weight: 650;
      }

      .scope-description {
        margin: 5px 0 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .empty-scopes {
        margin: 0;
        padding: 14px 16px;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .trust-note {
        display: flex;
        gap: 10px;
        margin-top: 16px;
        border: 1px solid rgba(0, 94, 162, 0.28);
        border-radius: 8px;
        background: var(--accent-soft);
        padding: 13px 14px;
        color: #d8efff;
        font-size: 13px;
        line-height: 1.45;
      }

      .trust-note strong {
        display: block;
        color: #ffffff;
        font-weight: 650;
      }

      .trust-icon {
        flex: 0 0 auto;
        color: #9dd5ff;
        font-weight: 800;
      }

      form {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
        margin-top: 22px;
      }

      .button {
        min-height: 44px;
        border-radius: 8px;
        border: 1px solid transparent;
        padding: 0 16px;
        cursor: pointer;
        font-size: 14px;
        font-weight: 650;
        transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
      }

      .button-primary {
        background: var(--accent);
        color: #ffffff;
      }

      .button-primary:hover {
        background: var(--accent-hover);
      }

      .button-secondary {
        border-color: var(--danger-border);
        background: var(--danger-soft);
        color: var(--danger-text);
      }

      .button-secondary:hover {
        border-color: rgba(239, 68, 68, 0.44);
        background: rgba(239, 68, 68, 0.18);
      }

      @media (max-width: 520px) {
        .page {
          align-items: start;
          padding: 28px 14px;
        }

        .content {
          padding: 22px;
        }

        .status-bar,
        .metadata-row,
        .permission-header {
          flex-direction: column;
          align-items: flex-start;
        }

        .metadata-row {
          gap: 3px;
        }

        .metadata-row span:last-child {
          text-align: left;
        }

        form {
          grid-template-columns: 1fr;
        }
      }
    </style>
  </head>
  <body>
    <main class="page" aria-labelledby="authorize-title">
      <section class="consent-card">
        <div class="brand" aria-label="Ship">
          <div class="brand-mark" aria-hidden="true">S</div>
          <span>Ship</span>
        </div>
        <div class="panel">
          <div class="status-bar">
            <span class="status-label"><span class="status-dot" aria-hidden="true"></span> Secure authorization request</span>
            <span class="status-value">${accessTone}</span>
          </div>
          <div class="content">
            <div class="app-lockup">
              <div class="app-avatar" aria-hidden="true">${appInitial}</div>
              <div>
                <p class="eyebrow">Connection request</p>
                <h1 id="authorize-title">Authorize ${appName}</h1>
                <p class="summary">${appName} wants permission to connect to your Ship workspace.</p>
              </div>
            </div>

            <div class="metadata" aria-label="Connection details">
              <div class="metadata-row">
                <span>App</span>
                <span>${appName}</span>
              </div>
              <div class="metadata-row">
                <span>Redirects to</span>
                <span title="${fullRedirectUri}">${redirectHost}</span>
              </div>
            </div>

            <div class="permission-panel">
              <div class="permission-header">
                <div>
                  <p class="permission-title">Requested access</p>
                  <p class="permission-copy">Review what this app can use through the public Ship API.</p>
                </div>
                <span class="scope-count">${scopeCount} ${scopeCount === 1 ? 'scope' : 'scopes'}</span>
              </div>
              ${scopes}
            </div>

            <div class="trust-note">
              <span class="trust-icon" aria-hidden="true">i</span>
              <div>
                <strong>You can revoke this connection later.</strong>
                Ship will ask again if this app requests different permissions.
              </div>
            </div>

            <form method="post" action="/oauth/authorize/consent">
              <input type="hidden" name="request_id" value="${escapeHtml(input.requestId)}">
              <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}">
              <button class="button button-primary" type="submit" name="decision" value="approve">Authorize</button>
              <button class="button button-secondary" type="submit" name="decision" value="deny">Deny</button>
            </form>
          </div>
        </div>
      </section>
    </main>
  </body>
</html>`;
}

function renderConsentScopes(scopes: string[]): string {
  if (scopes.length === 0) {
    return '<p class="empty-scopes">This app is requesting basic account access.</p>';
  }

  return `<ul class="scope-list">${scopes.map(renderConsentScope).join('')}</ul>`;
}

function renderConsentScope(scope: string): string {
  const definition = SCOPE_DEFINITIONS_BY_NAME.get(scope);
  const description = definition?.description ?? 'Access this workspace resource through the public Ship API.';
  const action = definition?.action ?? scope.split(':')[1] ?? 'access';

  return `<li class="scope-item">
    <span class="scope-icon" aria-hidden="true">${scopeIconFor(action)}</span>
    <div>
      <div class="scope-name-row">
        <span class="scope-name">${escapeHtml(scope)}</span>
        <span class="scope-action">${escapeHtml(formatScopeAction(action))}</span>
      </div>
      <p class="scope-description">${escapeHtml(description)}</p>
    </div>
  </li>`;
}

function requestedAccessTone(scopes: string[]): string {
  if (scopes.length === 0) {
    return 'Basic access';
  }

  const readOnly = scopes.every((scope) => {
    const definition = SCOPE_DEFINITIONS_BY_NAME.get(scope);
    return definition ? definition.action === 'read' : scope.endsWith(':read');
  });

  return readOnly ? 'Read-only access' : 'Limited API access';
}

function formatScopeAction(action: string): string {
  return action.replace(/[-_]/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
}

function scopeIconFor(action: string): string {
  if (action === 'read') {
    return 'R';
  }

  if (action === 'write') {
    return 'W';
  }

  if (action === 'manage') {
    return 'M';
  }

  return 'A';
}

function formatRedirectHost(redirectUri: string): string {
  try {
    return new URL(redirectUri).host;
  } catch {
    return redirectUri;
  }
}

function appInitialFor(appName: string): string {
  return appName.trim().charAt(0).toUpperCase() || 'A';
}

function renderDeviceEntryHtml(userCode: string, errorMessage: string): string {
  const error = errorMessage
    ? `<div class="error-alert" role="alert">${escapeHtml(errorMessage)}</div>`
    : '';
  const escapedUserCode = escapeHtml(userCode);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Device login</title>
    ${renderOAuthDeviceStyles()}
  </head>
  <body>
    <main class="oauth-page" aria-labelledby="device-login-title">
      <section class="oauth-card">
        <div class="brand" aria-label="Ship">
          <div class="brand-mark" aria-hidden="true">S</div>
          <span>Ship</span>
        </div>
        <div class="panel">
          <div class="status-bar">
            <span class="status-label"><span class="status-dot" aria-hidden="true"></span> Device authorization</span>
            <span class="status-value">Code required</span>
          </div>
          <div class="content">
            <div class="app-lockup">
              <div class="app-avatar" aria-hidden="true">D</div>
              <div>
                <p class="eyebrow">Device flow</p>
                <h1 id="device-login-title" class="oauth-title">Device login</h1>
                <p class="summary">Enter the code shown by your device or command line to continue in Ship.</p>
              </div>
            </div>

            ${error}

            <form class="single-action" method="get" action="/oauth/device/verify">
              <div class="field">
                <label class="field-label" for="user_code">Code</label>
                <input class="text-input" id="user_code" name="user_code" value="${escapedUserCode}" autocomplete="one-time-code" inputmode="text">
              </div>
              <button class="button button-primary" type="submit">Continue</button>
            </form>
          </div>
        </div>
      </section>
    </main>
  </body>
</html>`;
}

function renderDeviceApprovalHtml(input: {
  appName: string;
  scopes: string[];
  userCode: string;
  csrfToken: string;
}): string {
  const appName = escapeHtml(input.appName);
  const appInitial = escapeHtml(appInitialFor(input.appName));
  const userCode = escapeHtml(input.userCode);
  const scopeCount = input.scopes.length;
  const accessTone = requestedAccessTone(input.scopes);
  const scopes = renderConsentScopes(input.scopes);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${appName}</title>
    ${renderOAuthDeviceStyles()}
  </head>
  <body>
    <main class="oauth-page" aria-labelledby="device-authorize-title">
      <section class="oauth-card">
        <div class="brand" aria-label="Ship">
          <div class="brand-mark" aria-hidden="true">S</div>
          <span>Ship</span>
        </div>
        <div class="panel">
          <div class="status-bar">
            <span class="status-label"><span class="status-dot" aria-hidden="true"></span> Secure device authorization</span>
            <span class="status-value">${accessTone}</span>
          </div>
          <div class="content">
            <div class="app-lockup">
              <div class="app-avatar" aria-hidden="true">${appInitial}</div>
              <div>
                <p class="eyebrow">Device request</p>
                <h1 id="device-authorize-title" class="oauth-title">Authorize ${appName}</h1>
                <p class="summary">Confirm code <strong class="inline-code">${userCode}</strong> before authorizing this device.</p>
              </div>
            </div>

            <div class="metadata" aria-label="Device connection details">
              <div class="metadata-row">
                <span>App</span>
                <span>${appName}</span>
              </div>
              <div class="metadata-row">
                <span>Device code</span>
                <span class="code-display">${userCode}</span>
              </div>
            </div>

            <div class="permission-panel">
              <div class="permission-header">
                <div>
                  <p class="permission-title">Requested access</p>
                  <p class="permission-copy">Review what this device can use through the public Ship API.</p>
                </div>
                <span class="scope-count">${scopeCount} ${scopeCount === 1 ? 'scope' : 'scopes'}</span>
              </div>
              ${scopes}
            </div>

            <div class="trust-note">
              <span class="trust-icon" aria-hidden="true">i</span>
              <div>
                <strong>Only continue if the code matches your device.</strong>
                You can revoke this connection later from Ship.
              </div>
            </div>

            <form class="button-row" method="post" action="/oauth/device/verify">
              <input type="hidden" name="user_code" value="${userCode}">
              <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}">
              <button class="button button-primary" type="submit" name="decision" value="approve">Authorize</button>
              <button class="button button-secondary" type="submit" name="decision" value="deny">Deny</button>
            </form>
          </div>
        </div>
      </section>
    </main>
  </body>
</html>`;
}

function renderOAuthDeviceStyles(): string {
  return `<style>
      :root {
        color-scheme: dark;
        --background: #0d0d0d;
        --panel: #161616;
        --panel-strong: #1f1f1f;
        --border: #2b2b2b;
        --border-strong: #3a3a3a;
        --foreground: #f5f5f5;
        --muted: #a3a3a3;
        --muted-strong: #d4d4d4;
        --accent: #005ea2;
        --accent-hover: #0b70ba;
        --accent-soft: rgba(0, 94, 162, 0.16);
        --danger-soft: rgba(239, 68, 68, 0.13);
        --danger-border: rgba(239, 68, 68, 0.26);
        --danger-text: #fca5a5;
      }

      * {
        box-sizing: border-box;
      }

      html,
      body {
        min-height: 100%;
      }

      body {
        margin: 0;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: var(--background);
        color: var(--foreground);
        -webkit-font-smoothing: antialiased;
        -moz-osx-font-smoothing: grayscale;
      }

      button,
      input {
        font: inherit;
      }

      :focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 3px;
      }

      .oauth-page {
        min-height: 100vh;
        display: grid;
        place-items: center;
        padding: 40px 20px;
      }

      .oauth-card {
        width: min(100%, 432px);
      }

      .brand {
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 10px;
        margin-bottom: 24px;
        color: var(--muted-strong);
        font-size: 14px;
        font-weight: 600;
        letter-spacing: 0;
      }

      .brand-mark {
        width: 34px;
        height: 34px;
        display: grid;
        place-items: center;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: #111;
        color: var(--foreground);
        font-weight: 700;
      }

      .panel {
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel);
        box-shadow: 0 24px 70px rgba(0, 0, 0, 0.42);
        overflow: hidden;
      }

      .status-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        border-bottom: 1px solid var(--border);
        background: #121212;
        padding: 14px 18px;
        color: var(--muted);
        font-size: 12px;
      }

      .status-label {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }

      .status-dot {
        width: 8px;
        height: 8px;
        flex: 0 0 auto;
        border-radius: 999px;
        background: #31c48d;
        box-shadow: 0 0 0 4px rgba(49, 196, 141, 0.12);
      }

      .status-value {
        color: var(--muted-strong);
        font-weight: 600;
        white-space: nowrap;
      }

      .content {
        padding: 28px;
      }

      .app-lockup {
        display: flex;
        align-items: flex-start;
        gap: 16px;
      }

      .app-avatar {
        width: 54px;
        height: 54px;
        display: grid;
        place-items: center;
        flex: 0 0 auto;
        border: 1px solid rgba(0, 94, 162, 0.36);
        border-radius: 8px;
        background: var(--accent-soft);
        color: #d8efff;
        font-size: 22px;
        font-weight: 700;
      }

      .eyebrow {
        margin: 1px 0 7px;
        color: var(--muted);
        font-size: 12px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }

      .oauth-title {
        margin: 0;
        color: var(--foreground);
        font-size: 25px;
        line-height: 1.16;
        font-weight: 650;
        letter-spacing: 0;
      }

      .summary {
        margin: 12px 0 0;
        color: var(--muted);
        font-size: 14px;
        line-height: 1.55;
      }

      .inline-code,
      .code-display {
        color: var(--foreground);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 13px;
        letter-spacing: 0.04em;
      }

      .metadata {
        display: grid;
        gap: 10px;
        margin-top: 24px;
        padding: 14px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: #111;
      }

      .metadata-row {
        display: flex;
        justify-content: space-between;
        gap: 18px;
        color: var(--muted);
        font-size: 13px;
      }

      .metadata-row span:last-child {
        min-width: 0;
        color: var(--muted-strong);
        font-weight: 600;
        text-align: right;
        overflow-wrap: anywhere;
      }

      .permission-panel {
        margin-top: 16px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--panel-strong);
      }

      .permission-header {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
        padding: 16px;
        border-bottom: 1px solid var(--border);
      }

      .permission-title {
        margin: 0;
        color: var(--foreground);
        font-size: 14px;
        font-weight: 650;
      }

      .permission-copy {
        margin: 4px 0 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .scope-count {
        flex: 0 0 auto;
        border: 1px solid var(--border-strong);
        border-radius: 999px;
        padding: 4px 9px;
        color: var(--muted-strong);
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
      }

      .scope-list {
        list-style: none;
        margin: 0;
        padding: 0;
      }

      .scope-item {
        display: flex;
        gap: 12px;
        padding: 14px 16px;
      }

      .scope-item + .scope-item {
        border-top: 1px solid var(--border);
      }

      .scope-icon {
        width: 30px;
        height: 30px;
        display: grid;
        place-items: center;
        flex: 0 0 auto;
        border: 1px solid rgba(255, 255, 255, 0.09);
        border-radius: 8px;
        background: rgba(255, 255, 255, 0.04);
        color: #9dd5ff;
        font-size: 15px;
        font-weight: 700;
      }

      .scope-name-row {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 8px;
      }

      .scope-name {
        color: var(--foreground);
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 13px;
        font-weight: 650;
      }

      .scope-action {
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.06);
        padding: 2px 7px;
        color: var(--muted-strong);
        font-size: 11px;
        font-weight: 650;
      }

      .scope-description {
        margin: 5px 0 0;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .empty-scopes {
        margin: 0;
        padding: 14px 16px;
        color: var(--muted);
        font-size: 13px;
        line-height: 1.45;
      }

      .trust-note,
      .error-alert {
        display: flex;
        gap: 10px;
        margin-top: 16px;
        border-radius: 8px;
        padding: 13px 14px;
        font-size: 13px;
        line-height: 1.45;
      }

      .trust-note {
        border: 1px solid rgba(0, 94, 162, 0.28);
        background: var(--accent-soft);
        color: #d8efff;
      }

      .trust-note strong {
        display: block;
        color: #ffffff;
        font-weight: 650;
      }

      .trust-icon {
        flex: 0 0 auto;
        color: #9dd5ff;
        font-weight: 800;
      }

      .error-alert {
        border: 1px solid var(--danger-border);
        background: var(--danger-soft);
        color: var(--danger-text);
      }

      .field {
        display: grid;
        gap: 8px;
      }

      .field-label {
        color: var(--muted-strong);
        font-size: 13px;
        font-weight: 650;
      }

      .text-input {
        width: 100%;
        min-height: 44px;
        border: 1px solid var(--border-strong);
        border-radius: 8px;
        background: #111;
        color: var(--foreground);
        padding: 0 13px;
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 15px;
        letter-spacing: 0.04em;
      }

      .button-row,
      .single-action {
        display: grid;
        gap: 10px;
        margin-top: 22px;
      }

      .button-row {
        grid-template-columns: 1fr 1fr;
      }

      .button {
        min-height: 44px;
        border-radius: 8px;
        border: 1px solid transparent;
        padding: 0 16px;
        cursor: pointer;
        font-size: 14px;
        font-weight: 650;
        transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
      }

      .button-primary {
        background: var(--accent);
        color: #ffffff;
      }

      .button-primary:hover {
        background: var(--accent-hover);
      }

      .button-secondary {
        border-color: var(--danger-border);
        background: var(--danger-soft);
        color: var(--danger-text);
      }

      .button-secondary:hover {
        border-color: rgba(239, 68, 68, 0.44);
        background: rgba(239, 68, 68, 0.18);
      }

      @media (max-width: 520px) {
        .oauth-page {
          align-items: start;
          padding: 28px 14px;
        }

        .content {
          padding: 22px;
        }

        .status-bar,
        .metadata-row,
        .permission-header {
          flex-direction: column;
          align-items: flex-start;
        }

        .metadata-row {
          gap: 3px;
        }

        .metadata-row span:last-child {
          text-align: left;
        }

        .button-row {
          grid-template-columns: 1fr;
        }
      }
    </style>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return char;
    }
  });
}

export default router;
