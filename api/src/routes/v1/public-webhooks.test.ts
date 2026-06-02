import http from 'http';
import crypto from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { validateWebhookTarget } from '../../services/webhooks.js';

describe('public v1 webhooks API', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_webhooks_${testRunId}`;
  const clientSecret = `ship_oas_webhooks_${testRunId}`;
  const manageToken = `pf_at_webhooks_manage_${testRunId}`;
  const noScopeToken = `pf_at_webhooks_none_${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let listener: http.Server;
  let listenerUrl: string;
  const receivedDeliveries: Array<{ headers: http.IncomingHttpHeaders; rawBody: string; receivedAt: number }> = [];

  beforeAll(async () => {
    listener = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        receivedDeliveries.push({
          headers: req.headers,
          rawBody: Buffer.concat(chunks).toString('utf8'),
          receivedAt: Date.now(),
        });
        res.statusCode = 202;
        res.end('accepted');
      });
    });
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start webhook test listener');
    }
    listenerUrl = `http://127.0.0.1:${address.port}/ship-webhook`;

    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Public Webhooks ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const user = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Public Webhooks User')
       RETURNING id`,
      [`public-webhooks-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
    );
    userId = user.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [workspaceId, userId]
    );

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Public Webhooks App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['documents:write', 'webhooks:manage'],
      ]
    );

    await issueToken(manageToken, ['documents:write', 'webhooks:manage']);
    await issueToken(noScopeToken, ['documents:write']);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
    });
  });

  it('requires webhooks:manage', async () => {
    const response = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${noScopeToken}`)
      .set('x-request-id', 'req_public_webhooks_missing_scope');

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: 'forbidden',
      message: 'Missing required scope: webhooks:manage',
      details: { required_scope: 'webhooks:manage' },
      request_id: 'req_public_webhooks_missing_scope',
    });
  });

  it('creates subscriptions, returns the raw signing secret once, and stores encrypted material', async () => {
    const response = await request(app)
      .post('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        target_url: listenerUrl,
        event_types: ['document.created'],
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual(expect.objectContaining({
      id: expect.any(String),
      target_url: listenerUrl,
      event_types: ['document.created'],
      active: true,
      signing_secret: expect.stringMatching(/^whsec_/),
      signing_secret_fingerprint: expect.any(String),
      signing_secret_version: 1,
    }));

    const stored = await pool.query(
      `SELECT signing_secret_ciphertext, signing_secret_key_id, signing_secret_hash
       FROM webhook_subscriptions
       WHERE id = $1`,
      [response.body.id]
    );
    expect(stored.rows[0].signing_secret_ciphertext).not.toBe(response.body.signing_secret);
    expect(stored.rows[0].signing_secret_ciphertext).not.toBe(stored.rows[0].signing_secret_hash);
    expect(stored.rows[0].signing_secret_key_id).toEqual(expect.any(String));

    const list = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`);

    expect(list.status).toBe(200);
    expect(list.body.data.some((subscription: { id: string }) => subscription.id === response.body.id)).toBe(true);
    expect(list.body.data.find((subscription: { id: string }) => subscription.id === response.body.id))
      .not.toHaveProperty('signing_secret');
  });

  it('rotates signing secrets and returns the new raw secret once', async () => {
    const created = await request(app)
      .post('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(created.status).toBe(201);

    const rotated = await request(app)
      .post(`/api/v1/webhooks/${created.body.id}/rotate`)
      .set('Authorization', `Bearer ${manageToken}`);

    expect(rotated.status).toBe(200);
    expect(rotated.body).toEqual(expect.objectContaining({
      id: created.body.id,
      signing_secret: expect.stringMatching(/^whsec_/),
      signing_secret_version: 2,
      signing_secret_fingerprint: expect.any(String),
    }));
    expect(rotated.body.signing_secret).not.toBe(created.body.signing_secret);

    const list = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`);
    const listed = list.body.data.find((subscription: { id: string }) => subscription.id === created.body.id);
    expect(listed.signing_secret_version).toBe(2);
    expect(listed).not.toHaveProperty('signing_secret');
  });

  it('delivers signed document.created webhooks and records delivery attempts', async () => {
    const subscription = await request(app)
      .post('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        target_url: listenerUrl,
        event_types: ['document.created'],
      });
    expect(subscription.status).toBe(201);

    const started = Date.now();
    const created = await request(app)
      .post('/api/v1/documents')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({ title: 'Webhook delivery document' });

    expect(created.status).toBe(201);
    const received = await waitFor(() => receivedDeliveries.find((delivery) => {
      const body = JSON.parse(delivery.rawBody);
      return body.data?.document?.id === created.body.id;
    }));
    expect(received).toBeDefined();
    expect(received!.receivedAt - started).toBeLessThan(2000);
    expect(received!.headers['ship-event']).toBe('document.created');

    const signatureHeader = String(received!.headers['ship-signature']);
    expect(verifySignature(received!.rawBody, signatureHeader, subscription.body.signing_secret)).toBe(true);
    expect(verifySignature(`${received!.rawBody} `, signatureHeader, subscription.body.signing_secret)).toBe(false);

    const delivery = await waitFor(async () => {
      const deliveries = await request(app)
        .get('/api/v1/webhooks/deliveries')
        .query({ limit: 10 })
        .set('Authorization', `Bearer ${manageToken}`);

      expect(deliveries.status).toBe(200);
      return deliveries.body.data.find((row: { webhook_subscription_id: string; status: string }) => (
        row.webhook_subscription_id === subscription.body.id && row.status === 'success'
      ));
    });
    expect(delivery).toEqual(expect.objectContaining({
      status: 'success',
      response_status: 202,
      response_excerpt: 'accepted',
      signing_secret_version: 1,
      latency_ms: expect.any(Number),
      attempted_at: expect.any(String),
      completed_at: expect.any(String),
    }));
  });

  it('rejects production private-network webhook targets after resolution', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(validateWebhookTarget('https://127.0.0.1/webhook'))
        .rejects.toThrow(/blocked private or metadata address/);
      await expect(validateWebhookTarget('http://example.com/webhook'))
        .rejects.toThrow(/https in production/);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it('rejects hash-only signing-secret storage by schema constraint', async () => {
    await expect(pool.query<never>(
      `INSERT INTO webhook_subscriptions (
         workspace_id, target_url, event_types, signing_secret_ciphertext,
         signing_secret_key_id, signing_secret_version, signing_secret_fingerprint,
         signing_secret_hash
       )
       VALUES ($1, $2, $3, $4, $5, 1, $6, $4)`,
      [
        workspaceId,
        listenerUrl,
        ['document.created'],
        'same-hash-only-value',
        'test-key',
        'fingerprint',
      ]
    )).rejects.toThrow(/webhook_subscriptions_secret_material_not_hash_only/);
  });

  async function issueToken(token: string, scopes: string[]): Promise<void> {
    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, workspace_id, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour')`,
      [hashOAuthToken(token), clientId, userId, workspaceId, scopes]
    );
  }
});

function verifySignature(rawBody: string, header: string, secret: string): boolean {
  const parts = Object.fromEntries(header.split(',').map((part) => {
    const [key, value] = part.split('=');
    return [key, value];
  }));
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parts.t}.${rawBody}`)
    .digest('hex');
  return parts.v1 === expected;
}

async function waitFor<T>(getValue: () => T | Promise<T>, timeoutMs = 2000): Promise<NonNullable<T>> {
  const started = Date.now();
  let lastValue: T;

  do {
    lastValue = await getValue();
    if (lastValue) return lastValue;
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() - started < timeoutMs);

  expect(lastValue).toBeTruthy();
  return lastValue as NonNullable<T>;
}
