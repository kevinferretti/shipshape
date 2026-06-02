import { beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../app.js';
import { pool } from '../db/client.js';
import { hashOAuthClientSecret } from '../services/oauth-apps.js';
import { hashOAuthToken, sha256Base64Url } from '../services/oauth-flow.js';
import { publicErrorMiddleware } from '../platform/api-errors/publicErrorMiddleware.js';
import { publicRequestIdMiddleware } from '../platform/api-errors/requestId.js';
import { oauthBearerMiddleware } from '../platform/auth/oauthBearer.js';
import { requireScope } from '../platform/scopes/requireScope.js';

describe('OAuth authorization code + PKCE public API flow', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const email = `oauth-flow-${testRunId}@ship.local`;
  const otherEmail = `oauth-flow-other-${testRunId}@ship.local`;
  const password = 'correct horse battery staple';
  const clientId = `ship_oac_test_${testRunId}`;
  const clientSecret = `ship_oas_test_${testRunId}`;
  const redirectUri = 'https://client.example.com/oauth/callback';
  const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~123';
  const challenge = sha256Base64Url(verifier);

  let workspaceId: string;
  let userId: string;
  let sessionCookie: string;
  let otherSessionCookie: string;

  beforeAll(async () => {
    const workspaceResult = await pool.query(
      `INSERT INTO workspaces (name)
       VALUES ($1)
       RETURNING id`,
      [`OAuth Flow ${testRunId}`]
    );
    workspaceId = workspaceResult.rows[0].id;

    const userResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'OAuth User')
       RETURNING id`,
      [email, await bcrypt.hash(password, 10)]
    );
    userId = userResult.rows[0].id;

    const otherUserResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Other OAuth User')
       RETURNING id`,
      [otherEmail, await bcrypt.hash(password, 10)]
    );
    const otherUserId = otherUserResult.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, userId, otherUserId]
    );

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Test OAuth Client', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        [redirectUri],
        ['documents:read'],
      ]
    );

    sessionCookie = await createSessionCookie(userId, workspaceId);
    otherSessionCookie = await createSessionCookie(otherUserId, workspaceId);
  });

  it('completes authorize, consent, token, and /api/v1/me', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_full_flow');
    expect(consent.status).toBe(200);
    expect(consent.headers['x-frame-options']).toBe('DENY');
    expect(consent.headers['content-security-policy']).toContain("frame-ancestors 'none'");

    const approval = await request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        request_id: extractHidden(consent.text, 'request_id'),
        csrf_token: extractHidden(consent.text, 'csrf_token'),
        decision: 'approve',
      });

    expect(approval.status).toBe(302);
    const authorizationCode = getAuthorizationCode(approval.headers.location);
    expect(authorizationCode).toMatch(/^pf_code_/);

    const tokenResponse = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      });

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.access_token).toMatch(/^pf_at_/);

    const me = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${tokenResponse.body.access_token}`)
      .set('x-request-id', 'req_oauth_me');

    expect(me.status).toBe(200);
    expect(me.body).toEqual({
      app: {
        id: expect.any(String),
        clientId,
        name: 'Test OAuth Client',
      },
      user: {
        id: userId,
        email,
        name: 'OAuth User',
      },
      workspace: {
        id: workspaceId,
        name: `OAuth Flow ${testRunId}`,
        role: 'admin',
      },
      scopes: ['documents:read'],
      token_id: expect.any(String),
      request_id: 'req_oauth_me',
    });
  });

  it('preserves a third-party-origin authorization request through login continuation', async () => {
    const start = await getConsentPage(undefined, 'state_login_continue');

    expect(start.status).toBe(302);
    expect(start.headers.location).toMatch(/^\/login\?returnTo=/);

    const returnTo = new URL(`https://ship.local${start.headers.location}`).searchParams.get('returnTo');
    expect(returnTo).toMatch(/^\/oauth\/authorize\/resume\?request_id=/);

    const csrf = await request(app).get('/api/csrf-token');
    const login = await request(app)
      .post('/api/auth/login')
      .set('Cookie', firstCookie(csrf.headers['set-cookie']))
      .set('x-csrf-token', csrf.body.token)
      .send({ email, password });
    expect(login.status).toBe(200);

    const loginSession = getCookieByName(login.headers['set-cookie'], 'session_id');
    const resumed = await request(app)
      .get(returnTo as string)
      .set('Cookie', loginSession);

    expect(resumed.status).toBe(200);
    expect(resumed.text).toContain('Authorize Test OAuth Client');
  });

  it('returns 400 invalid_grant for a wrong PKCE verifier', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_bad_pkce');
    const approval = await approveConsent(consent.text);
    const authorizationCode = getAuthorizationCode(approval.headers.location);

    const tokenResponse = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: 'wrongabcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~123',
      });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'PKCE verifier is invalid',
    });
  });

  it('rejects consent POST without CSRF', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_missing_csrf');
    const response = await request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        request_id: extractHidden(consent.text, 'request_id'),
        decision: 'approve',
      });

    expect(response.status).toBe(403);
  });

  it('opportunistically cleans up expired authorization requests on authorize', async () => {
    const expiredResult = await pool.query<{ id: string }>(
      `INSERT INTO oauth_authorization_requests (
         client_id, redirect_uri, state, scopes, code_challenge, code_challenge_method,
         csrf_token_hash, expires_at
       )
       VALUES ($1, $2, 'expired_state', '{}', $3, 'S256', $4, NOW() - INTERVAL '1 minute')
       RETURNING id`,
      [clientId, redirectUri, challenge, hashOAuthToken('expired-csrf')]
    );
    const expiredRequestId = expiredResult.rows[0]?.id;
    expect(expiredRequestId).toBeTruthy();

    const consent = await getConsentPage(sessionCookie, 'state_cleanup_authorize');
    expect(consent.status).toBe(200);

    const expired = await pool.query(
      `SELECT id
       FROM oauth_authorization_requests
       WHERE id = $1`,
      [expiredRequestId]
    );
    expect(expired.rows).toHaveLength(0);
  });

  it('rejects consent POST when CSRF material is replayed from a different session', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_session_bound_csrf');
    const response = await request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', otherSessionCookie)
      .type('form')
      .send({
        request_id: extractHidden(consent.text, 'request_id'),
        csrf_token: extractHidden(consent.text, 'csrf_token'),
        decision: 'approve',
      });

    expect(response.status).toBe(403);
    expect(response.text).toContain('Consent session does not match');
  });

  it('rejects replayed consent approval after the authorization request is consumed', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_replayed_consent');
    const requestId = extractHidden(consent.text, 'request_id');
    const csrfToken = extractHidden(consent.text, 'csrf_token');
    const approval = await request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        request_id: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
      });

    expect(approval.status).toBe(302);
    expect(getAuthorizationCode(approval.headers.location)).toMatch(/^pf_code_/);

    const replay = await request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        request_id: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
      });

    expect(replay.status).toBe(400);
    expect(replay.text).toContain('Authorization request is invalid or expired');
  });

  it('returns 400 invalid_grant when client_secret is missing', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_missing_client_secret');
    const approval = await approveConsent(consent.text);
    const authorizationCode = getAuthorizationCode(approval.headers.location);

    const tokenResponse = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
      });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'OAuth client is invalid',
    });
  });

  it('returns 400 invalid_grant when client_secret is wrong', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_wrong_client_secret');
    const approval = await approveConsent(consent.text);
    const authorizationCode = getAuthorizationCode(approval.headers.location);

    const tokenResponse = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: 'wrong-client-secret',
        code_verifier: verifier,
      });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'OAuth client is invalid',
    });
  });

  it('returns distinct public auth failures for expired, legacy, session-only, missing, and malformed tokens', async () => {
    const token = await issueAccessToken('state_negative_tokens');

    await pool.query<never>(
      `UPDATE oauth_access_tokens
       SET expires_at = NOW() - INTERVAL '1 minute'
       WHERE token_hash = $1`,
      [hashOAuthToken(token)]
    );

    const expired = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .set('x-request-id', 'req_expired');
    expect(expired.status).toBe(401);
    expect(expired.body.code).toBe('token_expired');

    const legacy = await request(app)
      .get('/api/v1/me')
      .set('Authorization', 'Bearer ship_legacy_token')
      .set('x-request-id', 'req_legacy');
    expect(legacy.status).toBe(401);
    expect(legacy.body.code).toBe('unauthorized');

    const sessionOnly = await request(app)
      .get('/api/v1/me')
      .set('Cookie', sessionCookie)
      .set('x-request-id', 'req_session_only');
    expect(sessionOnly.status).toBe(401);
    expect(sessionOnly.body.code).toBe('unauthorized');

    const missing = await request(app)
      .get('/api/v1/me')
      .set('x-request-id', 'req_missing');
    expect(missing.status).toBe(401);
    expect(missing.body.code).toBe('missing_bearer');

    const malformed = await request(app)
      .get('/api/v1/me')
      .set('Authorization', 'Bearer')
      .set('x-request-id', 'req_malformed');
    expect(malformed.status).toBe(401);
    expect(malformed.body.code).toBe('malformed_bearer');

    const invalid = await request(app)
      .get('/api/v1/me')
      .set('Authorization', 'Bearer pf_at_invalid')
      .set('x-request-id', 'req_invalid');
    expect(invalid.status).toBe(401);
    expect(invalid.body.code).toBe('invalid_token');
  });

  it('accepts a valid OAuth bearer request when an incidental Ship session cookie is present', async () => {
    const token = await issueAccessToken('state_bearer_with_session_cookie');

    const me = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${token}`)
      .set('Cookie', sessionCookie)
      .set('x-request-id', 'req_bearer_with_cookie');

    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(userId);
    expect(me.body.workspace.id).toBe(workspaceId);
    expect(me.body.request_id).toBe('req_bearer_with_cookie');
  });

  it('returns 403 ApiError shape when an OAuth token lacks a required scope', async () => {
    const token = await issueAccessToken('state_insufficient_scope');
    const scopedApp = express();

    scopedApp.use(publicRequestIdMiddleware);
    scopedApp.get(
      '/api/v1/scope-probe',
      oauthBearerMiddleware,
      requireScope('documents:write'),
      (_req, res) => {
        res.json({ ok: true });
      }
    );
    scopedApp.use(publicErrorMiddleware);

    const response = await request(scopedApp)
      .get('/api/v1/scope-probe')
      .set('Authorization', `Bearer ${token}`)
      .set('x-request-id', 'req_insufficient_scope');

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: 'forbidden',
      message: 'Missing required scope: documents:write',
      details: { required_scope: 'documents:write' },
      request_id: 'req_insufficient_scope',
    });
  });

  async function getConsentPage(cookie: string | undefined, state: string) {
    const req = request(app)
      .get('/oauth/authorize')
      .query({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'documents:read',
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      });

    if (cookie) {
      req.set('Cookie', cookie);
    }

    return req;
  }

  async function approveConsent(html: string) {
    return request(app)
      .post('/oauth/authorize/consent')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        request_id: extractHidden(html, 'request_id'),
        csrf_token: extractHidden(html, 'csrf_token'),
        decision: 'approve',
      });
  }

  async function issueAccessToken(state: string): Promise<string> {
    const consent = await getConsentPage(sessionCookie, state);
    const approval = await approveConsent(consent.text);
    const authorizationCode = getAuthorizationCode(approval.headers.location);

    const tokenResponse = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code: authorizationCode,
        redirect_uri: redirectUri,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      });

    expect(tokenResponse.status).toBe(200);
    return tokenResponse.body.access_token;
  }
});

async function createSessionCookie(userId: string, workspaceId: string): Promise<string> {
  const sessionId = `oauth-test-${cryptoSafeId()}`;
  await pool.query<never>(
    `INSERT INTO sessions (id, user_id, workspace_id, expires_at, last_activity, user_agent, ip_address)
     VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes', NOW(), 'test', '127.0.0.1')`,
    [sessionId, userId, workspaceId]
  );

  return `session_id=${sessionId}`;
}

function extractHidden(html: string, name: string): string {
  const match = html.match(new RegExp(`name="${name}" value="([^"]+)"`));
  if (!match?.[1]) {
    throw new Error(`Missing hidden input ${name}`);
  }

  return match[1];
}

function getCookieByName(setCookie: string[] | string | undefined, name: string): string {
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = cookies.find(value => value.startsWith(`${name}=`));
  if (!cookie) {
    throw new Error(`Missing cookie ${name}`);
  }

  const cookieValue = cookie.split(';')[0];
  if (!cookieValue) {
    throw new Error(`Missing cookie ${name}`);
  }

  return cookieValue;
}

function firstCookie(setCookie: string[] | string | undefined): string {
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  return cookies[0]?.split(';')[0] ?? '';
}

function cryptoSafeId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function getAuthorizationCode(location: string | undefined): string {
  if (!location) {
    throw new Error('Missing OAuth redirect location');
  }

  const authorizationCode = new URL(location).searchParams.get('code');
  if (!authorizationCode) {
    throw new Error('Missing authorization code');
  }

  return authorizationCode;
}
