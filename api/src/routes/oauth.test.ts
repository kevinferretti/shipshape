import { beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../app.js';
import { pool } from '../db/client.js';
import {
  hashOAuthClientSecret,
  isCurrentOAuthClientSecretHash,
  legacySha256OAuthClientSecretHash,
} from '../services/oauth-apps.js';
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
  const publicClientId = `ship_oac_public_${testRunId}`;
  const redirectUri = 'https://client.example.com/oauth/callback';
  const verifier =
    'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~123';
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
      [`OAuth Flow ${testRunId}`],
    );
    workspaceId = workspaceResult.rows[0].id;

    const userResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'OAuth User')
       RETURNING id`,
      [email, await bcrypt.hash(password, 10)],
    );
    userId = userResult.rows[0].id;

    const otherUserResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Other OAuth User')
       RETURNING id`,
      [otherEmail, await bcrypt.hash(password, 10)],
    );
    const otherUserId = otherUserResult.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, userId, otherUserId],
    );

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         client_type, redirect_uris, requested_scopes
       )
       VALUES
         ($1, $2, 'Test OAuth Client', $3, $4, 'confidential', $5, $6),
         ($1, $2, 'Test CLI OAuth Client', $7, NULL, 'public', $8, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        [redirectUri],
        ['documents:read'],
        publicClientId,
        ['https://ship.local/cli-device/oauth-placeholder'],
      ],
    );

    sessionCookie = await createSessionCookie(userId, workspaceId);
    otherSessionCookie = await createSessionCookie(otherUserId, workspaceId);
  });

  it('completes authorize, consent, token, and /api/v1/me', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_full_flow');
    expect(consent.status).toBe(200);
    expect(consent.headers['x-frame-options']).toBe('DENY');
    expect(consent.headers['content-security-policy']).toContain(
      "frame-ancestors 'none'",
    );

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
    expect(tokenResponse.body.refresh_token).toMatch(/^pf_rt_/);
    expect(tokenResponse.body.expires_in).toBe(900);
    expect(tokenResponse.body.refresh_token_expires_in).toBe(30 * 24 * 60 * 60);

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

  it('accepts a legacy sha256 client secret hash and rehashes it after successful token exchange', async () => {
    await pool.query<never>(
      `UPDATE oauth_apps
       SET client_secret_hash = $1
       WHERE client_id = $2`,
      [legacySha256OAuthClientSecretHash(clientSecret), clientId],
    );

    const consent = await getConsentPage(sessionCookie, 'state_legacy_secret_rehash');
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

    const stored = await pool.query<{ client_secret_hash: string }>(
      `SELECT client_secret_hash
       FROM oauth_apps
       WHERE client_id = $1`,
      [clientId],
    );
    const migratedHash = stored.rows[0]?.client_secret_hash;
    if (!migratedHash) {
      throw new Error('Expected OAuth app client secret hash to be present after migration');
    }
    expect(isCurrentOAuthClientSecretHash(migratedHash)).toBe(true);
    expect(migratedHash).not.toBe(
      legacySha256OAuthClientSecretHash(clientSecret),
    );
  });

  it('renders the branded authorization consent page with scope context', async () => {
    const consent = await getConsentPage(sessionCookie, 'state_consent_visual');

    expect(consent.status).toBe(200);
    expect(consent.text).toContain('Secure authorization request');
    expect(consent.text).toContain('Authorize Test OAuth Client');
    expect(consent.text).toContain('client.example.com');
    expect(consent.text).toContain('Read-only access');
    expect(consent.text).toContain('documents:read');
    expect(consent.text).toContain('Read workspace-visible public document resources.');
    expect(consent.text).toContain('name="request_id" value="');
    expect(consent.text).toContain('name="csrf_token" value="');
    expect(consent.text).toContain('name="decision" value="approve"');
    expect(consent.text).toContain('name="decision" value="deny"');
  });

  it('completes device authorization grant and accesses /api/v1/me', async () => {
    const device = await request(app)
      .post('/oauth/device/code')
      .type('form')
      .send({
        client_id: publicClientId,
        scope: 'documents:read',
      });

    expect(device.status).toBe(200);
    expect(device.body.device_code).toMatch(/^pf_dc_/);
    expect(device.body.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(device.body.verification_uri).toMatch(/\/oauth\/device\/verify$/);
    expect(device.body.verification_uri_complete).toContain(device.body.user_code);
    expect(device.body.interval).toBe(5);

    const pending = await exchangeDeviceCode(device.body.device_code);
    expect(pending.status).toBe(400);
    expect(pending.body).toMatchObject({
      error: 'authorization_pending',
      interval: 5,
    });

    const tooFast = await exchangeDeviceCode(device.body.device_code);
    expect(tooFast.status).toBe(400);
    expect(tooFast.body).toMatchObject({
      error: 'slow_down',
      interval: 10,
    });

    const verify = await request(app)
      .get('/oauth/device/verify')
      .query({ user_code: device.body.user_code })
      .set('Cookie', sessionCookie);
    expect(verify.status).toBe(200);
    expect(verify.headers['x-frame-options']).toBe('DENY');
    expect(verify.headers['content-security-policy']).toContain(
      "frame-ancestors 'none'",
    );
    expect(verify.text).toContain('Authorize Test CLI OAuth Client');

    const approval = await request(app)
      .post('/oauth/device/verify')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        user_code: extractHidden(verify.text, 'user_code'),
        csrf_token: extractHidden(verify.text, 'csrf_token'),
        decision: 'approve',
      });
    expect(approval.status).toBe(200);
    expect(approval.text).toContain('Device login approved');

    await pool.query<never>(
      `UPDATE oauth_device_codes
       SET last_poll_at = NOW() - (poll_interval_seconds * INTERVAL '1 second')
       WHERE device_code_hash = $1`,
      [hashOAuthToken(device.body.device_code)],
    );

    const tokenResponse = await exchangeDeviceCode(device.body.device_code);
    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.access_token).toMatch(/^pf_at_/);
    expect(tokenResponse.body.refresh_token).toMatch(/^pf_rt_/);

    const me = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${tokenResponse.body.access_token}`)
      .set('x-request-id', 'req_device_me');

    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(userId);
    expect(me.body.app.clientId).toBe(publicClientId);
    expect(me.body.request_id).toBe('req_device_me');
  });

  it('renders branded device OAuth entry and authorization pages', async () => {
    const entry = await request(app).get('/oauth/device/verify');
    expect(entry.status).toBe(200);
    expect(entry.text).toContain('Device authorization');
    expect(entry.text).toContain('Device login');
    expect(entry.text).toContain('name="user_code"');

    const device = await createDeviceCode();
    const verify = await request(app)
      .get('/oauth/device/verify')
      .query({ user_code: device.user_code })
      .set('Cookie', sessionCookie);

    expect(verify.status).toBe(200);
    expect(verify.text).toContain('Secure device authorization');
    expect(verify.text).toContain('Authorize Test CLI OAuth Client');
    expect(verify.text).toContain('Confirm code');
    expect(verify.text).toContain(device.user_code);
    expect(verify.text).toContain('Read-only access');
    expect(verify.text).toContain('documents:read');
    expect(verify.text).toContain('Read workspace-visible public document resources.');
    expect(verify.text).toContain('name="user_code" value="');
    expect(verify.text).toContain('name="csrf_token" value="');
    expect(verify.text).toContain('name="decision" value="approve"');
    expect(verify.text).toContain('name="decision" value="deny"');
  });

  it('refreshes a public device token without a client secret and records public token policy', async () => {
    const device = await approveDeviceCode();
    const tokenResponse = await exchangeDeviceCode(device.device_code);
    expect(tokenResponse.status).toBe(200);

    const refreshResponse = await exchangePublicRefreshToken(tokenResponse.body.refresh_token);
    expect(refreshResponse.status).toBe(200);
    expect(refreshResponse.body.access_token).toMatch(/^pf_at_/);
    expect(refreshResponse.body.refresh_token).toMatch(/^pf_rt_/);
    expect(refreshResponse.body.refresh_token).not.toBe(tokenResponse.body.refresh_token);

    const storedRefresh = await pool.query(
      `SELECT issued_client_type, consumed_at
       FROM oauth_refresh_tokens
       WHERE token_hash = $1`,
      [hashOAuthToken(tokenResponse.body.refresh_token)],
    );
    expect(storedRefresh.rows[0]).toMatchObject({
      issued_client_type: 'public',
    });
    expect(storedRefresh.rows[0]?.consumed_at).toBeTruthy();
  });

  it('rejects a client secret on public-client device-code token exchange', async () => {
    const device = await approveDeviceCode();

    const tokenResponse = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: device.device_code,
      client_id: publicClientId,
      client_secret: 'not-a-real-public-secret',
    });

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'OAuth client is invalid',
    });
  });

  it('revokes the public refresh-token family when an already-rotated token is reused', async () => {
    const device = await approveDeviceCode();
    const tokenResponse = await exchangeDeviceCode(device.device_code);
    expect(tokenResponse.status).toBe(200);

    const firstRefresh = await exchangePublicRefreshToken(tokenResponse.body.refresh_token);
    expect(firstRefresh.status).toBe(200);

    const reuse = await exchangePublicRefreshToken(tokenResponse.body.refresh_token);
    expect(reuse.status).toBe(400);
    expect(reuse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has already been used',
    });

    const familyRows = await pool.query(
      `SELECT revoked_at
       FROM oauth_refresh_tokens
       WHERE family_id = (
         SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = $1
       )`,
      [hashOAuthToken(tokenResponse.body.refresh_token)],
    );
    expect(familyRows.rows.length).toBeGreaterThanOrEqual(2);
    expect(familyRows.rows.every((row) => row.revoked_at)).toBe(true);

    const childAfterFamilyRevocation = await exchangePublicRefreshToken(
      firstRefresh.body.refresh_token,
    );
    expect(childAfterFamilyRevocation.status).toBe(400);
    expect(childAfterFamilyRevocation.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has been revoked',
    });
  });

  it('rejects a client secret on public-client refresh', async () => {
    const device = await approveDeviceCode();
    const tokenResponse = await exchangeDeviceCode(device.device_code);
    expect(tokenResponse.status).toBe(200);

    const refreshResponse = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: tokenResponse.body.refresh_token,
      client_id: publicClientId,
      client_secret: 'not-a-real-public-secret',
    });

    expect(refreshResponse.status).toBe(400);
    expect(refreshResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'OAuth client is invalid',
    });
  });

  it('returns access_denied for denied device authorization', async () => {
    const device = await createDeviceCode();
    const verify = await request(app)
      .get('/oauth/device/verify')
      .query({ user_code: device.user_code })
      .set('Cookie', sessionCookie);

    const denial = await request(app)
      .post('/oauth/device/verify')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        user_code: extractHidden(verify.text, 'user_code'),
        csrf_token: extractHidden(verify.text, 'csrf_token'),
        decision: 'deny',
      });
    expect(denial.status).toBe(200);

    const tokenResponse = await exchangeDeviceCode(device.device_code);
    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'access_denied',
      error_description: 'Device authorization was denied',
    });
  });

  it('returns expired_token for expired device codes', async () => {
    const device = await createDeviceCode();
    await pool.query<never>(
      `UPDATE oauth_device_codes
       SET expires_at = NOW() - INTERVAL '1 second'
       WHERE device_code_hash = $1`,
      [hashOAuthToken(device.device_code)],
    );

    const tokenResponse = await exchangeDeviceCode(device.device_code);
    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body).toEqual({
      error: 'expired_token',
      error_description: 'Device code has expired',
    });
  });

  it('rate-limits repeated invalid device verification attempts for a user code', async () => {
    const device = await createDeviceCode();
    const verify = await request(app)
      .get('/oauth/device/verify')
      .query({ user_code: device.user_code })
      .set('Cookie', sessionCookie);
    const postedUserCode = extractHidden(verify.text, 'user_code');

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await request(app)
        .post('/oauth/device/verify')
        .set('Cookie', sessionCookie)
        .type('form')
        .send({
          user_code: postedUserCode,
          csrf_token: 'wrong-csrf',
          decision: 'approve',
        });
      expect(response.status).toBe(403);
    }

    const locked = await request(app)
      .post('/oauth/device/verify')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        user_code: postedUserCode,
        csrf_token: extractHidden(verify.text, 'csrf_token'),
        decision: 'approve',
    });
    expect(locked.status).toBe(429);
  });

  it('rate-limits repeated unknown device verification code lookups', async () => {
    const unknownUserCode = `ZZZZ-${cryptoSafeId().slice(0, 4).toUpperCase()}`;
    await deleteDeviceVerificationAttempts(unknownUserCode);

    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await request(app)
          .get('/oauth/device/verify')
          .query({ user_code: unknownUserCode })
          .set('Cookie', sessionCookie);
        expect(response.status).toBe(200);
        expect(response.text).toContain('Device code is invalid or expired.');
      }

      const locked = await request(app)
        .get('/oauth/device/verify')
        .query({ user_code: unknownUserCode })
        .set('Cookie', sessionCookie);
      expect(locked.status).toBe(429);
      expect(locked.text).toContain(
        'Too many verification attempts. Please try again later.',
      );
    } finally {
      await deleteDeviceVerificationAttempts(unknownUserCode);
    }
  });

  it('rotates refresh tokens on one-time use', async () => {
    const original = await issueTokenPair('state_refresh_rotation');

    const refreshResponse = await exchangeRefreshToken(original.refreshToken);
    expect(refreshResponse.status).toBe(200);
    expect(refreshResponse.body.access_token).toMatch(/^pf_at_/);
    expect(refreshResponse.body.refresh_token).toMatch(/^pf_rt_/);
    expect(refreshResponse.body.refresh_token).not.toBe(original.refreshToken);
    expect(refreshResponse.body.expires_in).toBe(900);
    expect(refreshResponse.body.refresh_token_expires_in).toBe(
      30 * 24 * 60 * 60,
    );

    const oldRefresh = await pool.query(
      `SELECT consumed_at
       FROM oauth_refresh_tokens
       WHERE token_hash = $1`,
      [hashOAuthToken(original.refreshToken)],
    );
    expect(oldRefresh.rows[0]?.consumed_at).toBeTruthy();

    const me = await request(app)
      .get('/api/v1/me')
      .set('Authorization', `Bearer ${refreshResponse.body.access_token}`)
      .set('x-request-id', 'req_refresh_rotation');
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(userId);
  });

  it('requires client_secret for confidential-client refresh', async () => {
    const original = await issueTokenPair('state_confidential_refresh_secret_required');

    const refreshResponse = await request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: original.refreshToken,
      client_id: clientId,
    });

    expect(refreshResponse.status).toBe(400);
    expect(refreshResponse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'OAuth client is invalid',
    });
  });

  it('invalidates a refresh-token family when an old token is reused', async () => {
    const original = await issueTokenPair('state_refresh_reuse_detection');
    const firstRefresh = await exchangeRefreshToken(original.refreshToken);
    expect(firstRefresh.status).toBe(200);

    const reuse = await exchangeRefreshToken(original.refreshToken);
    expect(reuse.status).toBe(400);
    expect(reuse.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has already been used',
    });

    const familyRows = await pool.query(
      `SELECT revoked_at
       FROM oauth_refresh_tokens
       WHERE family_id = (
         SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = $1
       )`,
      [hashOAuthToken(original.refreshToken)],
    );
    expect(familyRows.rows.length).toBeGreaterThanOrEqual(2);
    expect(familyRows.rows.every((row) => row.revoked_at)).toBe(true);

    const childAfterFamilyRevocation = await exchangeRefreshToken(
      firstRefresh.body.refresh_token,
    );
    expect(childAfterFamilyRevocation.status).toBe(400);
    expect(childAfterFamilyRevocation.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has been revoked',
    });
  });

  it('returns public OAuth errors for invalid, expired, and revoked refresh tokens', async () => {
    const invalid = await exchangeRefreshToken('pf_rt_invalid');
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token is invalid',
    });

    const expiredPair = await issueTokenPair('state_expired_refresh');
    await pool.query<never>(
      `UPDATE oauth_refresh_tokens
       SET expires_at = NOW() - INTERVAL '1 minute'
       WHERE token_hash = $1`,
      [hashOAuthToken(expiredPair.refreshToken)],
    );
    const expired = await exchangeRefreshToken(expiredPair.refreshToken);
    expect(expired.status).toBe(400);
    expect(expired.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has expired',
    });

    const revokedPair = await issueTokenPair('state_revoked_refresh');
    await pool.query<never>(
      `UPDATE oauth_refresh_tokens
       SET revoked_at = NOW()
       WHERE token_hash = $1`,
      [hashOAuthToken(revokedPair.refreshToken)],
    );
    const revoked = await exchangeRefreshToken(revokedPair.refreshToken);
    expect(revoked.status).toBe(400);
    expect(revoked.body).toEqual({
      error: 'invalid_grant',
      error_description: 'Refresh token has been revoked',
    });
  });

  it('blocks refresh and derived access after OAuth app revocation', async () => {
    const tokenPair = await issueTokenPair('state_app_revocation_refresh');
    const refreshResponse = await exchangeRefreshToken(tokenPair.refreshToken);
    expect(refreshResponse.status).toBe(200);

    await pool.query<never>(
      `UPDATE oauth_apps
       SET revoked_at = NOW()
       WHERE client_id = $1`,
      [clientId],
    );

    try {
      const refreshAfterRevocation = await exchangeRefreshToken(
        refreshResponse.body.refresh_token,
      );
      expect(refreshAfterRevocation.status).toBe(400);
      expect(refreshAfterRevocation.body).toEqual({
        error: 'invalid_grant',
        error_description: 'OAuth app has been revoked',
      });

      const me = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${refreshResponse.body.access_token}`)
        .set('x-request-id', 'req_revoked_app_access');
      expect(me.status).toBe(401);
      expect(me.body.code).toBe('revoked_app');
    } finally {
      await pool.query<never>(
        `UPDATE oauth_apps
         SET revoked_at = NULL
         WHERE client_id = $1`,
        [clientId],
      );
    }
  });

  it('blocks refresh and derived access after workspace membership removal', async () => {
    const tokenPair = await issueTokenPair('state_membership_removed_refresh');
    const refreshResponse = await exchangeRefreshToken(tokenPair.refreshToken);
    expect(refreshResponse.status).toBe(200);

    await pool.query<never>(
      `DELETE FROM workspace_memberships
       WHERE workspace_id = $1 AND user_id = $2`,
      [workspaceId, userId],
    );

    try {
      const refreshAfterMembershipRemoval = await exchangeRefreshToken(
        refreshResponse.body.refresh_token,
      );
      expect(refreshAfterMembershipRemoval.status).toBe(400);
      expect(refreshAfterMembershipRemoval.body).toEqual({
        error: 'invalid_grant',
        error_description: 'Workspace membership is no longer valid',
      });

      const me = await request(app)
        .get('/api/v1/me')
        .set('Authorization', `Bearer ${refreshResponse.body.access_token}`)
        .set('x-request-id', 'req_removed_membership_access');
      expect(me.status).toBe(401);
      expect(me.body.code).toBe('membership_invalid');
    } finally {
      await pool.query<never>(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role)
         VALUES ($1, $2, 'admin')
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [workspaceId, userId],
      );
    }
  });

  it('preserves a third-party-origin authorization request through login continuation', async () => {
    const start = await getConsentPage(undefined, 'state_login_continue');

    expect(start.status).toBe(302);
    expect(start.headers.location).toMatch(/^\/login\?returnTo=/);

    const returnTo = new URL(
      `https://ship.local${start.headers.location}`,
    ).searchParams.get('returnTo');
    expect(returnTo).toMatch(/^\/oauth\/authorize\/resume\?request_id=/);

    const csrf = await request(app).get('/api/csrf-token');
    const login = await request(app)
      .post('/api/auth/login')
      .set('Cookie', firstCookie(csrf.headers['set-cookie']))
      .set('x-csrf-token', csrf.body.token)
      .send({ email, password });
    expect(login.status).toBe(200);

    const loginSession = getCookieByName(
      login.headers['set-cookie'],
      'session_id',
    );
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
        code_verifier:
          'wrongabcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~123',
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
      [clientId, redirectUri, challenge, hashOAuthToken('expired-csrf')],
    );
    const expiredRequestId = expiredResult.rows[0]?.id;
    expect(expiredRequestId).toBeTruthy();

    const consent = await getConsentPage(
      sessionCookie,
      'state_cleanup_authorize',
    );
    expect(consent.status).toBe(200);

    const expired = await pool.query(
      `SELECT id
       FROM oauth_authorization_requests
       WHERE id = $1`,
      [expiredRequestId],
    );
    expect(expired.rows).toHaveLength(0);
  });

  it('rejects consent POST when CSRF material is replayed from a different session', async () => {
    const consent = await getConsentPage(
      sessionCookie,
      'state_session_bound_csrf',
    );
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
    const consent = await getConsentPage(
      sessionCookie,
      'state_replayed_consent',
    );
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
    expect(getAuthorizationCode(approval.headers.location)).toMatch(
      /^pf_code_/,
    );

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
    expect(replay.text).toContain(
      'Authorization request is invalid or expired',
    );
  });

  it('returns 400 invalid_grant when client_secret is missing', async () => {
    const consent = await getConsentPage(
      sessionCookie,
      'state_missing_client_secret',
    );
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
    const consent = await getConsentPage(
      sessionCookie,
      'state_wrong_client_secret',
    );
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
      [hashOAuthToken(token)],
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
      },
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
    const req = request(app).get('/oauth/authorize').query({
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

  async function issueTokenPair(
    state: string,
  ): Promise<{ accessToken: string; refreshToken: string }> {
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
    expect(tokenResponse.body.access_token).toMatch(/^pf_at_/);
    expect(tokenResponse.body.refresh_token).toMatch(/^pf_rt_/);
    return {
      accessToken: tokenResponse.body.access_token,
      refreshToken: tokenResponse.body.refresh_token,
    };
  }

  async function issueAccessToken(state: string): Promise<string> {
    const tokenPair = await issueTokenPair(state);
    return tokenPair.accessToken;
  }

  async function exchangeRefreshToken(refreshToken: string) {
    return request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
  }

  async function createDeviceCode(): Promise<{ device_code: string; user_code: string }> {
    const response = await request(app)
      .post('/oauth/device/code')
      .type('form')
      .send({
        client_id: publicClientId,
        scope: 'documents:read',
      });

    expect(response.status).toBe(200);
    return {
      device_code: response.body.device_code,
      user_code: response.body.user_code,
    };
  }

  async function exchangeDeviceCode(deviceCode: string) {
    return request(app).post('/oauth/token').type('form').send({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
      client_id: publicClientId,
    });
  }

  async function exchangePublicRefreshToken(refreshToken: string) {
    return request(app).post('/oauth/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: publicClientId,
    });
  }

  async function approveDeviceCode(): Promise<{ device_code: string; user_code: string }> {
    const device = await createDeviceCode();
    const verify = await request(app)
      .get('/oauth/device/verify')
      .query({ user_code: device.user_code })
      .set('Cookie', sessionCookie);
    expect(verify.status).toBe(200);

    const approval = await request(app)
      .post('/oauth/device/verify')
      .set('Cookie', sessionCookie)
      .type('form')
      .send({
        user_code: extractHidden(verify.text, 'user_code'),
        csrf_token: extractHidden(verify.text, 'csrf_token'),
        decision: 'approve',
      });
    expect(approval.status).toBe(200);

    await pool.query<never>(
      `UPDATE oauth_device_codes
       SET last_poll_at = NOW() - (poll_interval_seconds * INTERVAL '1 second')
       WHERE device_code_hash = $1`,
      [hashOAuthToken(device.device_code)],
    );

    return device;
  }
});

async function createSessionCookie(
  userId: string,
  workspaceId: string,
): Promise<string> {
  const sessionId = `oauth-test-${cryptoSafeId()}`;
  await pool.query<never>(
    `INSERT INTO sessions (id, user_id, workspace_id, expires_at, last_activity, user_agent, ip_address)
     VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes', NOW(), 'test', '127.0.0.1')`,
    [sessionId, userId, workspaceId],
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

function getCookieByName(
  setCookie: string[] | string | undefined,
  name: string,
): string {
  const cookies = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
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
  const cookies = Array.isArray(setCookie)
    ? setCookie
    : setCookie
      ? [setCookie]
      : [];
  return cookies[0]?.split(';')[0] ?? '';
}

function cryptoSafeId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

async function deleteDeviceVerificationAttempts(userCode: string): Promise<void> {
  await pool.query<never>(
    `DELETE FROM oauth_device_verification_attempts
     WHERE user_code_hash = $1 AND client_id = $2`,
    [hashOAuthToken(userCode), ''],
  );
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
