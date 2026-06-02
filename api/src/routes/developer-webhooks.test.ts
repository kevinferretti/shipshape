import http from 'http';
import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { pool } from '../db/client.js';
import { hashOAuthClientSecret } from '../services/oauth-apps.js';
import { DocumentService } from '../services/documents.js';

describe('Developer webhooks API', () => {
  const app = createApp();
  const testRunId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const testWorkspaceName = `Developer Webhooks ${testRunId}`;
  const adminEmail = `developer-webhooks-admin-${testRunId}@ship.local`;
  const memberEmail = `developer-webhooks-member-${testRunId}@ship.local`;

  let workspaceId: string;
  let adminUserId: string;
  let memberUserId: string;
  let adminSessionCookie: string;
  let memberSessionCookie: string;
  let adminCsrfToken: string;
  let memberCsrfToken: string;
  let oauthAppId: string;
  let oauthAppWithoutWebhookScopeId: string;
  let listener: http.Server;
  let listenerUrl: string;
  let responseStatus = 400;
  const receivedReplayHeaders: http.IncomingHttpHeaders[] = [];

  beforeAll(async () => {
    listener = http.createServer((req, res) => {
      receivedReplayHeaders.push(req.headers);
      req.resume();
      res.statusCode = responseStatus;
      res.end(responseStatus === 400 ? 'dead letter' : 'replayed');
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start webhook test listener');
    }
    listenerUrl = `http://127.0.0.1:${address.port}/ship-webhook`;

    const workspaceResult = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [testWorkspaceName]
    );
    workspaceId = workspaceResult.rows[0].id;

    const adminResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, 'test-hash', 'Developer Webhooks Admin')
       RETURNING id`,
      [adminEmail]
    );
    adminUserId = adminResult.rows[0].id;

    const memberResult = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, 'test-hash', 'Developer Webhooks Member')
       RETURNING id`,
      [memberEmail]
    );
    memberUserId = memberResult.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, adminUserId, memberUserId]
    );

    oauthAppId = await createOAuthApp(['documents:write', 'webhooks:manage']);
    oauthAppWithoutWebhookScopeId = await createOAuthApp(['documents:write']);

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
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
    });
    await pool.query<never>('DELETE FROM sessions WHERE user_id IN ($1, $2)', [
      adminUserId,
      memberUserId,
    ]);
    await pool.query<never>('DELETE FROM webhook_deliveries WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM webhook_events WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM webhook_subscriptions WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM oauth_apps WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM documents WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM workspace_memberships WHERE workspace_id = $1', [workspaceId]);
    await pool.query<never>('DELETE FROM users WHERE id IN ($1, $2)', [adminUserId, memberUserId]);
    await pool.query<never>('DELETE FROM workspaces WHERE id = $1', [workspaceId]);
  });

  it('allows a workspace admin to create a subscription and stores only encrypted signing material', async () => {
    const response = await request(app)
      .post('/api/developer/webhooks')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        oauth_app_id: oauthAppId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });

    expect(response.status).toBe(201);
    expect(response.body.success).toBe(true);
    expect(response.body.data.subscription.signing_secret).toMatch(/^whsec_/);
    expect(response.body.data.subscription.warning).toContain('will not be shown again');

    const stored = await pool.query(
      `SELECT signing_secret_ciphertext, signing_secret_hash
       FROM webhook_subscriptions
       WHERE id = $1`,
      [response.body.data.subscription.id]
    );

    expect(stored.rows[0].signing_secret_ciphertext).not.toBe(response.body.data.subscription.signing_secret);
    expect(stored.rows[0].signing_secret_ciphertext).not.toBe(stored.rows[0].signing_secret_hash);

    const list = await request(app)
      .get('/api/developer/webhooks')
      .set('Cookie', adminSessionCookie);

    expect(list.status).toBe(200);
    const listed = list.body.data.subscriptions.find((row: { id: string }) => (
      row.id === response.body.data.subscription.id
    ));
    expect(listed).toBeDefined();
    expect(listed).not.toHaveProperty('signing_secret');
  });

  it('rejects OAuth apps that did not request webhooks:manage', async () => {
    const response = await request(app)
      .post('/api/developer/webhooks')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        oauth_app_id: oauthAppWithoutWebhookScopeId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.message).toContain('webhooks:manage');
  });

  it('rejects non-admins, missing CSRF, and legacy token auth', async () => {
    const memberResponse = await request(app)
      .post('/api/developer/webhooks')
      .set('Cookie', memberSessionCookie)
      .set('x-csrf-token', memberCsrfToken)
      .send({
        oauth_app_id: oauthAppId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(memberResponse.status).toBe(403);

    const csrfResponse = await request(app)
      .post('/api/developer/webhooks')
      .set('Cookie', adminSessionCookie)
      .send({
        oauth_app_id: oauthAppId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(csrfResponse.status).toBe(403);

    const tokenResponse = await request(app)
      .post('/api/developer/webhooks')
      .set('Authorization', 'Bearer ship_legacy_token')
      .send({
        oauth_app_id: oauthAppId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(tokenResponse.status).toBe(401);
    expect(tokenResponse.body.error.message).toBe('Webhook management requires session authentication');
  });

  it('lists failed deliveries and replays them', async () => {
    responseStatus = 400;
    receivedReplayHeaders.length = 0;
    const subscription = await request(app)
      .post('/api/developer/webhooks')
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken)
      .send({
        oauth_app_id: oauthAppId,
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(subscription.status).toBe(201);

    await DocumentService.createWikiDocument({
      userId: adminUserId,
      workspaceId,
      title: 'Developer webhook replay document',
      visibility: 'workspace',
    });

    const failedDelivery = await waitFor(async () => {
      const deliveries = await request(app)
        .get('/api/developer/webhooks/deliveries')
        .query({ limit: 20 })
        .set('Cookie', adminSessionCookie);
      expect(deliveries.status).toBe(200);
      return deliveries.body.data.deliveries.find((row: { webhook_subscription_id: string; status: string }) => (
        row.webhook_subscription_id === subscription.body.data.subscription.id && row.status === 'dlq'
      ));
    });
    expect(failedDelivery.response_status).toBe(400);

    const originalIdempotencyKey = receivedReplayHeaders[0]?.['ship-idempotency-key'];
    responseStatus = 202;
    const replay = await request(app)
      .post(`/api/developer/webhooks/deliveries/${failedDelivery.id}/replay`)
      .set('Cookie', adminSessionCookie)
      .set('x-csrf-token', adminCsrfToken);

    expect(replay.status).toBe(200);
    expect(replay.body.data.delivery).toEqual(expect.objectContaining({
      id: failedDelivery.id,
      status: 'success',
      response_status: 202,
    }));
    expect(receivedReplayHeaders[1]?.['ship-idempotency-key']).toBe(originalIdempotencyKey);
  });

  async function createOAuthApp(scopes: string[]): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        workspaceId,
        adminUserId,
        `Developer Webhooks App ${scopes.join(',')}`,
        `ship_oac_dev_webhooks_${crypto.randomBytes(8).toString('hex')}`,
        hashOAuthClientSecret(`ship_oas_dev_webhooks_${crypto.randomBytes(8).toString('hex')}`),
        ['https://client.example.com/callback'],
        scopes,
      ]
    );
    const app = result.rows[0];
    if (!app) {
      throw new Error('OAuth app fixture creation did not return a row');
    }
    return app.id;
  }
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

async function waitFor<T>(callback: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  let lastError: unknown;

  while (Date.now() - started < timeoutMs) {
    try {
      const result = await callback();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  if (lastError) throw lastError;
  throw new Error('Timed out waiting for condition');
}
