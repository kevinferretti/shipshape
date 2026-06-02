import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { ApiError } from '../platform/api-errors/ApiError.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AUTHORIZATION_CODE_TTL_MS,
  AUTHORIZATION_REQUEST_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  assertRequestedScopesAllowed,
  cleanupExpiredOAuthFlowArtifacts,
  findOAuthApp,
  generateAccessToken,
  generateAuthorizationCode,
  generateCsrfToken,
  generateRefreshToken,
  getValidSession,
  hashOAuthToken,
  parseScopes,
  sha256Base64Url,
  userHasWorkspaceMembership,
  validateClientSecret,
} from '../services/oauth-flow.js';

const router = Router();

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

const tokenBodySchema = z.discriminatedUnion('grant_type', [
  authorizationCodeTokenBodySchema,
  refreshTokenBodySchema,
]);

router.use((_req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  next();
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

    if (!app || !validateClientSecret(app, parsed.client_secret)) {
      throw invalidGrant('OAuth client is invalid');
    }

    if (app.revoked_at) {
      throw invalidGrant('OAuth app has been revoked');
    }

    if (parsed.grant_type === 'refresh_token') {
      await exchangeRefreshToken(res, parsed);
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
        clientId: parsed.client_id,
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
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');
    const refreshResult = await client.query(
      `SELECT id, family_id, client_id, user_id, workspace_id, scopes,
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
      clientId: parsed.client_id,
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
  clientId: string;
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
       token_hash, client_id, user_id, workspace_id, scopes, expires_at
     )
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      hashOAuthToken(accessToken),
      input.clientId,
      input.userId,
      input.workspaceId,
      input.scopes,
      new Date(Date.now() + ACCESS_TOKEN_TTL_SECONDS * 1000),
    ],
  );

  await client.query<never>(
    `INSERT INTO oauth_refresh_tokens (
       token_hash, family_id, parent_token_id, client_id, user_id, workspace_id,
       scopes, expires_at
     )
     VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, $4, $5, $6, $7, $8)`,
    [
      hashOAuthToken(refreshToken),
      input.refreshFamilyId ?? null,
      input.parentRefreshTokenId ?? null,
      input.clientId,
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
