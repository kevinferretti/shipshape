import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import { createApp } from '../app.js';
import { pool } from '../db/client.js';
import { hashOAuthClientSecret } from '../services/oauth-apps.js';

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
    expect(stored.rows[0].client_secret_hash).toBe(hashOAuthClientSecret(rawSecret));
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
    const oldHash = hashOAuthClientSecret(oldRawSecret);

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

    expect(stored.rows[0].client_secret_hash).toBe(
      hashOAuthClientSecret(rotateResponse.body.data.app.client_secret)
    );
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
