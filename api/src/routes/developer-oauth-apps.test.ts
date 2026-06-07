import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { createApp } from '../app.js';
import { pool } from '../db/client.js';
import { scopeRegistry } from '../platform/scopes/ScopeRegistry.js';
import { isCurrentOAuthClientSecretHash, verifyOAuthClientSecret } from '../services/oauth-apps.js';
import { hashOAuthToken } from '../services/oauth-flow.js';

describe('Developer OAuth apps API', () => {
  const app = createApp();
  const testRunId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const testWorkspaceName = `OAuth Apps Test ${testRunId}`;
  const adminEmail = `oauth-admin-${testRunId}@ship.local`;
  const memberEmail = `oauth-member-${testRunId}@ship.local`;

  let workspaceId: string;
  let adminUserId: string;
  let memberUserId: string;
  let adminSessionCookie: string;
  let memberSessionCookie: string;
  let adminCsrfToken: string;
  let memberCsrfToken: string;

  beforeAll(async () => {
    const workspaceResult = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [testWorkspaceName]
    );
    workspaceId = workspaceResult.rows[0].id;

    const adminResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, 'test-hash', 'OAuth Admin')
       RETURNING id`,
      [adminEmail]
    );
    adminUserId = adminResult.rows[0].id;

    const memberResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, 'test-hash', 'OAuth Member')
       RETURNING id`,
      [memberEmail]
    );
    memberUserId = memberResult.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, adminUserId, memberUserId]
    );

    adminSessionCookie = await createSessionCookie(adminUserId, workspaceId);
    memberSessionCookie = await createSessionCookie(memberUserId, workspaceId);

    const adminCsrf = await request(app)
      .get('/api/csrf-token')
      .set('Cookie', adminSessionCookie);
    adminCsrfToken = adminCsrf.body.token;
    adminSessionCookie = appendSetCookie(adminSessionCookie, adminCsrf.headers['set-cookie']);

    const memberCsrf = await request(app)
      .get('/api/csrf-token')
      .set('Cookie', memberSessionCookie);
    memberCsrfToken = memberCsrf.body.token;
    memberSessionCookie = appendSetCookie(memberSessionCookie, memberCsrf.headers['set-cookie']);
  });

  afterAll(async () => {
    await pool.query<never>('DELETE FROM public_api_audit_logs WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM oauth_access_tokens WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM oauth_app_secret_rotations WHERE rotated_by_user_id IN ($1, $2)', [
      adminUserId,
      memberUserId,
    ]);
    await pool.query<never>('DELETE FROM oauth_apps WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM sessions WHERE user_id IN ($1, $2)', [
      adminUserId,
      memberUserId,
    ]);
    await pool.query<never>('DELETE FROM workspace_memberships WHERE workspace_id = $1', [
      workspaceId,
    ]);
    await pool.query<never>('DELETE FROM users WHERE id IN ($1, $2)', [adminUserId, memberUserId]);
    await pool.query<never>('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
  });

  it('allows a workspace admin to create an app and stores only the secret hash', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Docs client',
        redirect_uris: ['https://Example.com:443/oauth/callback'],
        requested_scopes: ['documents:read'],
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.data.app.client_id).toMatch(/^ship_oac_/);
    expect(response.body.data.app.client_type).toBe('confidential');
    expect(response.body.data.app.client_secret).toMatch(/^ship_oas_/);
    expect(response.body.data.app.redirect_uris).toEqual(['https://example.com/oauth/callback']);

    const rawSecret = response.body.data.app.client_secret;
    const stored = await pool.query(
      `SELECT client_secret_hash, client_type FROM oauth_apps WHERE id = $1`,
      [response.body.data.app.id]
    );

    expect(stored.rows[0].client_type).toBe('confidential');
    expect(isCurrentOAuthClientSecretHash(stored.rows[0].client_secret_hash)).toBe(true);
    await expect(verifyOAuthClientSecret(rawSecret, stored.rows[0].client_secret_hash)).resolves.toEqual({
      valid: true,
      needsRehash: false,
    });
    expect(stored.rows[0].client_secret_hash).not.toBe(rawSecret);
  });

  it('allows a workspace admin to create a public app without a client secret', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'CLI client',
        client_type: 'public',
        redirect_uris: ['https://ship.local/cli-device/oauth-placeholder'],
        requested_scopes: ['documents:read'],
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.data.app.client_type).toBe('public');
    expect(response.body.data.app).not.toHaveProperty('client_secret');
    expect(response.body.data.app).not.toHaveProperty('warning');

    const stored = await pool.query(
      `SELECT client_secret_hash, client_type FROM oauth_apps WHERE id = $1`,
      [response.body.data.app.id]
    );
    expect(stored.rows[0]).toMatchObject({
      client_secret_hash: null,
      client_type: 'public',
    });
  });

  it('does not return a client secret from the list endpoint', async () => {
    const response = await request(app)
      .get('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.apps.length).toBeGreaterThan(0);
    expect(response.body.data.apps[0]).not.toHaveProperty('client_secret');
    expect(response.body.data.apps[0]).not.toHaveProperty('client_secret_hash');
  });

  it('lists registry-backed public OAuth scopes for the developer portal', async () => {
    const response = await request(app)
      .get('/api/developer/oauth-apps/scopes')
      .set('Cookie', adminSessionCookie);

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.data.scopes).toEqual(scopeRegistry.list());
    expect(response.body.data.scopes.map((scope: { name: string }) => scope.name)).toEqual([
      'documents:read',
      'documents:write',
      'issues:read',
      'issues:write',
      'sprints:read',
      'sprints:write',
      'webhooks:manage',
    ]);
  });

  it('issues a short-lived dogfood token for app-scoped public webhook operations', async () => {
    const createResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Portal webhook dogfood client',
        redirect_uris: ['https://portal.example.com/callback'],
        requested_scopes: ['documents:read', 'webhooks:manage'],
      });
    const appId = createResponse.body.data.app.id;
    const clientId = createResponse.body.data.app.client_id;

    const tokenResponse = await request(app)
      .post(`/api/developer/oauth-apps/${appId}/dogfood-token`)
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken);

    expect(tokenResponse.status).toBe(200);
    expect(tokenResponse.body.success).toBe(true);
    expect(tokenResponse.body.data.access_token).toMatch(/^pf_at_/);
    expect(tokenResponse.body.data.scopes).toEqual(['webhooks:manage']);
    expect(tokenResponse.body.data).not.toHaveProperty('refresh_token');

    const stored = await pool.query(
      `SELECT client_id, user_id, workspace_id, scopes, expires_at
       FROM oauth_access_tokens
       WHERE token_hash = $1`,
      [hashOAuthToken(tokenResponse.body.data.access_token)]
    );
    expect(stored.rows[0]).toMatchObject({
      client_id: clientId,
      user_id: adminUserId,
      workspace_id: workspaceId,
      scopes: ['webhooks:manage'],
    });
    expect(new Date(stored.rows[0].expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it('rejects dogfood tokens for apps without webhooks:manage', async () => {
    const createResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Portal docs-only client',
        redirect_uris: ['https://portal.example.com/docs-only'],
        requested_scopes: ['documents:read'],
      });

    const tokenResponse = await request(app)
      .post(`/api/developer/oauth-apps/${createResponse.body.data.app.id}/dogfood-token`)
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken);

    expect(tokenResponse.status).toBe(400);
    expect(tokenResponse.body.error.message).toContain('webhooks:manage');
  });

  it('rejects dogfood token issuance for non-admin workspace members', async () => {
    const createResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Portal admin-only dogfood client',
        redirect_uris: ['https://portal.example.com/admin-only'],
        requested_scopes: ['webhooks:manage'],
      });

    const tokenResponse = await request(app)
      .post(`/api/developer/oauth-apps/${createResponse.body.data.app.id}/dogfood-token`)
      .set('Cookie', memberSessionCookie)
      .set('x-csrf-token', memberCsrfToken);

    expect(tokenResponse.status).toBe(403);
    expect(tokenResponse.body.error.code).toBe('FORBIDDEN');
  });

  it('rotates a secret, returns the new secret once, and invalidates the old hash', async () => {
    const createResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Rotation client',
        redirect_uris: ['https://rotation.example.com/callback'],
      });
    const appId = createResponse.body.data.app.id;
    const oldRawSecret = createResponse.body.data.app.client_secret;
    const originalStored = await pool.query(
      `SELECT client_secret_hash FROM oauth_apps WHERE id = $1`,
      [appId]
    );
    const oldHash = originalStored.rows[0].client_secret_hash;

    const rotateResponse = await request(app)
      .post(`/api/developer/oauth-apps/${appId}/rotate-secret`)
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken);

    expect(rotateResponse.status).toBe(200);
    expect(rotateResponse.body.data.app.client_type).toBe('confidential');
    expect(rotateResponse.body.data.app.client_secret).toMatch(/^ship_oas_/);
    expect(rotateResponse.body.data.app.client_secret).not.toBe(oldRawSecret);

    const stored = await pool.query(
      `SELECT client_secret_hash FROM oauth_apps WHERE id = $1`,
      [appId]
    );
    const rotations = await pool.query(
      `SELECT previous_client_secret_hash FROM oauth_app_secret_rotations WHERE oauth_app_id = $1`,
      [appId]
    );

    expect(isCurrentOAuthClientSecretHash(stored.rows[0].client_secret_hash)).toBe(true);
    await expect(
      verifyOAuthClientSecret(rotateResponse.body.data.app.client_secret, stored.rows[0].client_secret_hash)
    ).resolves.toEqual({
      valid: true,
      needsRehash: false,
    });
    expect(stored.rows[0].client_secret_hash).not.toBe(oldHash);
    expect(rotations.rows[0].previous_client_secret_hash).toBe(oldHash);

    const listResponse = await request(app)
      .get('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie);
    const listedApp = listResponse.body.data.apps.find((appRow: { id: string }) => appRow.id === appId);
    expect(listedApp).not.toHaveProperty('client_secret');
  });

  it('rejects secret rotation for public apps', async () => {
    const createResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Public rotation client',
        client_type: 'public',
        redirect_uris: ['https://ship.local/public-rotation-placeholder'],
      });
    const appId = createResponse.body.data.app.id;

    const rotateResponse = await request(app)
      .post(`/api/developer/oauth-apps/${appId}/rotate-secret`)
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken);

    expect(rotateResponse.status).toBe(400);
    expect(rotateResponse.body.error.message).toBe(
      'Public OAuth apps do not have client secrets to rotate',
    );
  });

  it('rejects non-admin workspace members', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', memberSessionCookie)
      .set('x-csrf-token', memberCsrfToken)
      .send({
        name: 'Member client',
        redirect_uris: ['https://member.example.com/callback'],
      });

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
  });

  it('rejects state-changing requests with missing CSRF', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .send({
        name: 'Missing CSRF client',
        redirect_uris: ['https://csrf.example.com/callback'],
      });

    expect(response.status).toBe(403);
  });

  it('rejects legacy API-token authentication', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Authorization', 'Bearer ship_legacy_token')
      .send({
        name: 'Legacy token client',
        redirect_uris: ['https://legacy.example.com/callback'],
      });

    expect(response.status).toBe(401);
    expect(response.body.success).toBe(false);
    expect(response.body.error.message).toBe('OAuth app management requires session authentication');
  });

  it('validates redirect URIs', async () => {
    const response = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Invalid redirect client',
        redirect_uris: ['http://example.com/callback'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('lists public API audit logs with workspace isolation, filters, and cursor pagination', async () => {
    const appResponse = await request(app)
      .post('/api/developer/oauth-apps')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        name: 'Audit client',
        redirect_uris: ['https://audit.example.com/callback'],
        requested_scopes: ['documents:read', 'documents:write'],
      });
    const oauthAppId = appResponse.body.data.app.id;
    const clientId = appResponse.body.data.app.client_id;

    const otherWorkspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Other Audit Workspace ${testRunId}`]
    );
    const otherWorkspaceId = otherWorkspace.rows[0].id;
    const otherApp = await pool.query(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         client_type, redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Other Audit Client', 'ship_oac_other_audit', 'hash',
         'confidential', ARRAY['https://other.example.com/callback'], ARRAY['documents:read'])
       RETURNING id`,
      [otherWorkspaceId, adminUserId]
    );

    try {
      await pool.query<never>(
        `INSERT INTO public_api_audit_logs (
           workspace_id, oauth_app_id, client_id, user_id, method, route,
           required_scope, status_code, latency_ms, request_id, created_at
         )
         VALUES
           ($1, $2, $3, $4, 'GET', 'GET /api/v1/documents', 'documents:read', 200, 12.5, 'req-audit-1', now() - interval '1 minute'),
           ($1, $2, $3, $4, 'POST', 'POST /api/v1/documents', 'documents:write', 201, 44, 'req-audit-2', now() - interval '2 minutes'),
           ($1, $2, $3, $4, 'GET', 'GET /api/v1/me', NULL, 200, 3, 'req-audit-3', now() - interval '3 minutes'),
           ($5, $6, 'ship_oac_other_audit', $4, 'GET', 'GET /api/v1/documents', 'documents:read', 200, 7, 'req-other-workspace', now())`,
        [workspaceId, oauthAppId, clientId, adminUserId, otherWorkspaceId, otherApp.rows[0].id]
      );

      const firstPage = await request(app)
        .get('/api/developer/oauth-apps/audit-logs?limit=2')
        .set('Cookie', adminSessionCookie);

      expect(firstPage.status).toBe(200);
      expect(firstPage.body.success).toBe(true);
      expect(firstPage.body.data.logs).toHaveLength(2);
      expect(firstPage.body.data.logs.map((row: { request_id: string }) => row.request_id)).not.toContain('req-other-workspace');
      expect(firstPage.body.data.logs[0]).toMatchObject({
        oauth_app_id: oauthAppId,
        app_name: 'Audit client',
        client_id: clientId,
        user_id: adminUserId,
        user_email: adminEmail,
        route: 'GET /api/v1/documents',
        scope: 'documents:read',
        status: 200,
        request_id: 'req-audit-1',
      });
      expect(firstPage.body.data.next_cursor).toEqual(expect.any(String));

      const secondPage = await request(app)
        .get(`/api/developer/oauth-apps/audit-logs?limit=2&cursor=${encodeURIComponent(firstPage.body.data.next_cursor)}`)
        .set('Cookie', adminSessionCookie);

      expect(secondPage.status).toBe(200);
      expect(secondPage.body.data.logs.map((row: { request_id: string }) => row.request_id)).toEqual(['req-audit-3']);
      expect(secondPage.body.data.next_cursor).toBeNull();

      const filtered = await request(app)
        .get(`/api/developer/oauth-apps/audit-logs?app_id=${oauthAppId}&route=documents&scope=documents%3Awrite&status=201&min_latency_ms=40&max_latency_ms=50&request_id=req-audit-2`)
        .set('Cookie', adminSessionCookie);

      expect(filtered.status).toBe(200);
      expect(filtered.body.data.logs).toHaveLength(1);
      expect(filtered.body.data.logs[0]).toMatchObject({
        request_id: 'req-audit-2',
        route: 'POST /api/v1/documents',
        scope: 'documents:write',
        status: 201,
        latency_ms: 44,
      });
    } finally {
      await pool.query<never>('DELETE FROM public_api_audit_logs WHERE workspace_id = $1', [otherWorkspaceId]);
      await pool.query<never>('DELETE FROM oauth_apps WHERE workspace_id = $1', [otherWorkspaceId]);
      await pool.query<never>('DELETE FROM workspaces WHERE id = $1', [otherWorkspaceId]);
    }
  });

  it('rejects public API audit log cursors with malformed UUID ids', async () => {
    const invalidCursor = Buffer.from(JSON.stringify({
      created_at: '2026-06-02T00:00:00.000Z',
      id: 'not-a-uuid',
    }), 'utf8').toString('base64url');

    const response = await request(app)
      .get('/api/developer/oauth-apps/audit-logs')
      .query({ cursor: invalidCursor })
      .set('Cookie', adminSessionCookie);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid cursor',
      },
    });
  });

  it('rejects non-admins from public API audit logs', async () => {
    const response = await request(app)
      .get('/api/developer/oauth-apps/audit-logs')
      .set('Cookie', memberSessionCookie);

    expect(response.status).toBe(403);
    expect(response.body.success).toBe(false);
  });
});

async function createSessionCookie(userId: string, workspaceId: string): Promise<string> {
  const sessionId = crypto.randomBytes(32).toString('hex');
  await pool.query<never>(
    `INSERT INTO sessions (id, user_id, workspace_id, expires_at)
     VALUES ($1, $2, $3, now() + interval '1 hour')`,
    [sessionId, userId, workspaceId]
  );
  return `session_id=${sessionId}`;
}

function appendSetCookie(existingCookie: string, setCookie: string | string[] | undefined): string {
  const firstSetCookie = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const connectSidCookie = firstSetCookie?.split(';')[0] || '';
  return connectSidCookie ? `${existingCookie}; ${connectSidCookie}` : existingCookie;
}
