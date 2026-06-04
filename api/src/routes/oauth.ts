import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { ApiError } from '../platform/api-errors/ApiError.js';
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
  validateClientSecret,
  type OAuthApp,
  type OAuthClientType,
} from '../services/oauth-flow.js';

const router = Router();
const DEVICE_VERIFICATION_ATTEMPT_LIMIT = 5;
const DEVICE_VERIFICATION_LOCK_MINUTES = 15;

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

      if (!validateTokenEndpointClientAuthentication(app, parsed.client_secret)) {
        throw invalidGrant('OAuth client is invalid');
      }

      await exchangeDeviceCode(res, parsed, app);
      return;
    }

    if (!app || !validateTokenEndpointClientAuthentication(app, parsed.client_secret)) {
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
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Device login</title>
  </head>
  <body>
    <main>
      <h1>Device login</h1>
      <p>${escapeHtml(message)}</p>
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

function validateTokenEndpointClientAuthentication(
  app: OAuthApp,
  clientSecret: string | undefined,
): boolean {
  if (app.client_type === 'confidential') {
    return validateClientSecret(app, clientSecret);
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
  scopes: string[];
  requestId: string;
  csrfToken: string;
}): string {
  const scopes =
    input.scopes.length > 0
      ? `<ul>${input.scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join('')}</ul>`
      : '<p>This app is requesting basic account access.</p>';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${escapeHtml(input.appName)}</title>
  </head>
  <body>
    <main>
      <h1>Authorize ${escapeHtml(input.appName)}</h1>
      <p>Review the access requested by this app.</p>
      ${scopes}
      <form method="post" action="/oauth/authorize/consent">
        <input type="hidden" name="request_id" value="${escapeHtml(input.requestId)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}">
        <button type="submit" name="decision" value="approve">Authorize</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </form>
    </main>
  </body>
</html>`;
}

function renderDeviceEntryHtml(userCode: string, errorMessage: string): string {
  const error = errorMessage
    ? `<p role="alert">${escapeHtml(errorMessage)}</p>`
    : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Device login</title>
  </head>
  <body>
    <main>
      <h1>Device login</h1>
      ${error}
      <form method="get" action="/oauth/device/verify">
        <label for="user_code">Code</label>
        <input id="user_code" name="user_code" value="${escapeHtml(userCode)}" autocomplete="one-time-code">
        <button type="submit">Continue</button>
      </form>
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
  const scopes =
    input.scopes.length > 0
      ? `<ul>${input.scopes.map((scope) => `<li>${escapeHtml(scope)}</li>`).join('')}</ul>`
      : '<p>This app is requesting basic account access.</p>';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Authorize ${escapeHtml(input.appName)}</title>
  </head>
  <body>
    <main>
      <h1>Authorize ${escapeHtml(input.appName)}</h1>
      <p>Confirm code <strong>${escapeHtml(input.userCode)}</strong>.</p>
      ${scopes}
      <form method="post" action="/oauth/device/verify">
        <input type="hidden" name="user_code" value="${escapeHtml(input.userCode)}">
        <input type="hidden" name="csrf_token" value="${escapeHtml(input.csrfToken)}">
        <button type="submit" name="decision" value="approve">Authorize</button>
        <button type="submit" name="decision" value="deny">Deny</button>
      </form>
    </main>
  </body>
</html>`;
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
