import http from 'http';
import crypto from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { inProcessEventBus } from '../../platform/events/InProcessEventBus.js';
import {
  REQUIRED_EVENT_TYPES,
  type PlatformEvent,
  type PlatformEventType,
} from '../../platform/events/EventRegistry.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { WebhookService, validateWebhookTarget } from '../../services/webhooks.js';

describe('public v1 webhooks API', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_webhooks_${testRunId}`;
  const otherClientId = `ship_oac_webhooks_other_${testRunId}`;
  const clientSecret = `ship_oas_webhooks_${testRunId}`;
  const manageToken = `pf_at_webhooks_manage_${testRunId}`;
  const otherManageToken = `pf_at_webhooks_other_manage_${testRunId}`;
  const noScopeToken = `pf_at_webhooks_none_${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let listener: http.Server;
  let listenerUrl: string;
  const testListeners: http.Server[] = [];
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

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Public Webhooks Other App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        otherClientId,
        hashOAuthClientSecret(`${clientSecret}_other`),
        ['https://other-client.example.com/callback'],
        ['documents:write', 'webhooks:manage'],
      ]
    );

    await issueToken(manageToken, ['documents:write', 'webhooks:manage']);
    await issueToken(otherManageToken, ['documents:write', 'webhooks:manage'], otherClientId);
    await issueToken(noScopeToken, ['documents:write']);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      listener.close((error) => error ? reject(error) : resolve());
    });
    await Promise.all(testListeners.map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })));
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
    expect(list.body.next_cursor).toBeNull();
    expect(list.body.data.find((subscription: { id: string }) => subscription.id === response.body.id))
      .not.toHaveProperty('signing_secret');
  });

  it('cursor-paginates webhook subscriptions and rejects invalid cursors', async () => {
    const firstCreated = await createSubscription(listenerUrl);
    const secondCreated = await createSubscription(listenerUrl);
    expect(firstCreated.status).toBe(201);
    expect(secondCreated.status).toBe(201);

    const firstPage = await request(app)
      .get('/api/v1/webhooks')
      .query({ limit: 1 })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(1);
    expect(firstPage.body.next_cursor).toEqual(expect.any(String));

    const secondPage = await request(app)
      .get('/api/v1/webhooks')
      .query({ limit: 1, cursor: firstPage.body.next_cursor })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(secondPage.status).toBe(200);
    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.data[0].id).not.toBe(firstPage.body.data[0].id);

    const invalidCursor = Buffer.from(JSON.stringify({
      id: 'not-a-uuid',
      timestamp: '2026-01-01T00:00:00.000Z',
    }), 'utf8').toString('base64url');
    const invalid = await request(app)
      .get('/api/v1/webhooks')
      .query({ cursor: invalidCursor })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('validation_failed');
  });

  it('accepts and delivers every registry webhook event type to matching subscriptions', async () => {
    const response = await request(app)
      .post('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        target_url: listenerUrl,
        event_types: REQUIRED_EVENT_TYPES,
      });

    expect(response.status).toBe(201);
    expect(response.body.event_types).toEqual([...REQUIRED_EVENT_TYPES]);

    const events = REQUIRED_EVENT_TYPES.map((eventType) => platformEvent(eventType, workspaceId, userId));
    for (const event of events) {
      await inProcessEventBus.publish(event);
    }

    await waitFor(() => {
      const receivedTypes = new Set(
        receivedDeliveries
          .map((delivery) => JSON.parse(delivery.rawBody) as PlatformEvent)
          .filter((event) => events.some((expected) => expected.id === event.id))
          .map((event) => event.type)
      );
      return REQUIRED_EVENT_TYPES.every((eventType) => receivedTypes.has(eventType));
    }, 3000);

    const deliveries = await waitFor(async () => {
      const list = await request(app)
        .get('/api/v1/webhooks/deliveries')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${manageToken}`);
      expect(list.status).toBe(200);
      const deliveredTypes = new Set(
        list.body.data
          .filter((row: { webhook_subscription_id: string }) => row.webhook_subscription_id === response.body.id)
          .map((row: { event_type: string }) => row.event_type)
      );
      return REQUIRED_EVENT_TYPES.every((eventType) => deliveredTypes.has(eventType))
        ? deliveredTypes
        : undefined;
    }, 3000);
    expect([...deliveries].sort()).toEqual([...REQUIRED_EVENT_TYPES].sort());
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

  it('updates subscription target URL, event types, and active state', async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; rawBody: string }> = [];
    const updatedUrl = await startWebhookListener((req, rawBody, res) => {
      received.push({ headers: req.headers, rawBody });
      res.statusCode = 202;
      res.end('updated');
    });
    const subscription = await createSubscription(listenerUrl);
    expect(subscription.status).toBe(201);

    const deactivated = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        target_url: updatedUrl,
        event_types: ['issue.assigned'],
        active: false,
      });

    expect(deactivated.status).toBe(200);
    expect(deactivated.body).toEqual(expect.objectContaining({
      id: subscription.body.id,
      target_url: updatedUrl,
      event_types: ['issue.assigned'],
      active: false,
      signing_secret_version: 1,
    }));
    expect(deactivated.body).not.toHaveProperty('signing_secret');

    await inProcessEventBus.publish(platformEvent('issue.assigned', workspaceId, userId));
    const noInactiveDelivery = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 100 })
      .set('Authorization', `Bearer ${manageToken}`);
    expect(noInactiveDelivery.status).toBe(200);
    expect(noInactiveDelivery.body.data.some((row: { webhook_subscription_id: string }) => (
      row.webhook_subscription_id === subscription.body.id
    ))).toBe(false);
    expect(received).toHaveLength(0);

    const reactivated = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({
        event_types: ['document.created'],
        active: true,
      });
    expect(reactivated.status).toBe(200);
    expect(reactivated.body).toEqual(expect.objectContaining({
      event_types: ['document.created'],
      active: true,
    }));

    const created = await createDocument('Webhook reactivated subscription document');
    expect(created.status).toBe(201);
    await waitFor(() => received.find((delivery) => {
      const body = JSON.parse(delivery.rawBody);
      return body.data?.document?.id === created.body.id
        && delivery.headers['ship-webhook-id'] === subscription.body.id;
    }));
  });

  it('rejects invalid subscription updates', async () => {
    const subscription = await createSubscription(listenerUrl);
    expect(subscription.status).toBe(201);

    const empty = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({});
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('validation_failed');

    const invalidTarget = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({ target_url: 'not a url' });
    expect(invalidTarget.status).toBe(400);
    expect(invalidTarget.body.code).toBe('validation_failed');

    const invalidEventTypes = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({ event_types: [] });
    expect(invalidEventTypes.status).toBe(400);
    expect(invalidEventTypes.body.code).toBe('validation_failed');
  });

  it('deletes subscriptions and hides them from future lifecycle operations', async () => {
    const subscription = await createSubscription(listenerUrl);
    expect(subscription.status).toBe(201);

    const deleted = await request(app)
      .delete(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`);
    expect(deleted.status).toBe(204);

    const list = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`);
    expect(list.status).toBe(200);
    expect(list.body.data.map((row: { id: string }) => row.id)).not.toContain(subscription.body.id);

    const updateDeleted = await request(app)
      .patch(`/api/v1/webhooks/${subscription.body.id}`)
      .set('Authorization', `Bearer ${manageToken}`)
      .send({ active: false });
    expect(updateDeleted.status).toBe(404);

    const rotateDeleted = await request(app)
      .post(`/api/v1/webhooks/${subscription.body.id}/rotate`)
      .set('Authorization', `Bearer ${manageToken}`);
    expect(rotateDeleted.status).toBe(404);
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
      return body.data?.document?.id === created.body.id
        && delivery.headers['ship-webhook-id'] === subscription.body.id;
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
      next_attempt_at: null,
      completed_at: expect.any(String),
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'success',
          response_status: 202,
          response_excerpt: 'accepted',
          latency_ms: expect.any(Number),
          completed_at: expect.any(String),
        }),
      ],
    }));
  });

  it('cursor-paginates webhook deliveries', async () => {
    const subscription = await createSubscription(listenerUrl);
    expect(subscription.status).toBe(201);

    const firstDocument = await createDocument('Webhook delivery cursor document one');
    const secondDocument = await createDocument('Webhook delivery cursor document two');
    expect(firstDocument.status).toBe(201);
    expect(secondDocument.status).toBe(201);

    await waitForDelivery(subscription.body.id, 'success');
    await waitFor(async () => {
      const list = await request(app)
        .get('/api/v1/webhooks/deliveries')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${manageToken}`);
      expect(list.status).toBe(200);
      const subscriptionDeliveries = list.body.data.filter(
        (row: { webhook_subscription_id: string }) => row.webhook_subscription_id === subscription.body.id
      );
      return subscriptionDeliveries.length >= 2 ? subscriptionDeliveries : undefined;
    });

    const firstPage = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 1 })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(1);
    expect(firstPage.body.next_cursor).toEqual(expect.any(String));

    const secondPage = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 1, cursor: firstPage.body.next_cursor })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(secondPage.status).toBe(200);
    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.data[0].id).not.toBe(firstPage.body.data[0].id);

    const invalidCursor = Buffer.from(JSON.stringify({
      id: 'not-a-uuid',
      timestamp: '2026-01-01T00:00:00.000Z',
    }), 'utf8').toString('base64url');
    const invalid = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ cursor: invalidCursor })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('validation_failed');
  });

  it('orders paged webhook deliveries by immutable creation time when attempted_at changes', async () => {
    const subscription = await createSubscription(listenerUrl);
    expect(subscription.status).toBe(201);

    const firstDocument = await createDocument('Webhook delivery attempted_at cursor document one');
    const secondDocument = await createDocument('Webhook delivery attempted_at cursor document two');
    expect(firstDocument.status).toBe(201);
    expect(secondDocument.status).toBe(201);

    const subscriptionDeliveries = await waitFor(async () => {
      const list = await request(app)
        .get('/api/v1/webhooks/deliveries')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${manageToken}`);
      expect(list.status).toBe(200);
      const rows = list.body.data.filter(
        (row: { webhook_subscription_id: string }) => row.webhook_subscription_id === subscription.body.id
      );
      return rows.length >= 2 ? rows : undefined;
    });

    const oldCreatedDelivery = subscriptionDeliveries[0];
    const newerCreatedDelivery = subscriptionDeliveries[1];
    const baseTimestamp = Date.now() + 60_000;
    const oldCreatedAt = new Date(baseTimestamp);
    const newerCreatedAt = new Date(baseTimestamp + 60_000);
    const oldAttemptedAt = new Date(baseTimestamp + 240_000);
    const newerAttemptedAt = new Date(baseTimestamp + 180_000);
    const createdFilterStart = new Date(baseTimestamp - 1_000).toISOString();
    const createdFilterBetween = new Date(baseTimestamp + 30_000).toISOString();

    await pool.query(
      `UPDATE webhook_deliveries
       SET created_at = CASE id
           WHEN $1 THEN $3::timestamptz
           WHEN $2 THEN $4::timestamptz
           ELSE created_at
         END,
         attempted_at = CASE id
           WHEN $1 THEN $5::timestamptz
           WHEN $2 THEN $6::timestamptz
           ELSE attempted_at
         END
       WHERE id IN ($1, $2)`,
      [
        oldCreatedDelivery.id,
        newerCreatedDelivery.id,
        oldCreatedAt.toISOString(),
        newerCreatedAt.toISOString(),
        oldAttemptedAt.toISOString(),
        newerAttemptedAt.toISOString(),
      ]
    );

    const firstPage = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 1, created_after: createdFilterStart })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(1);
    expect(firstPage.body.data[0].id).toBe(newerCreatedDelivery.id);

    const afterCreated = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 100, created_after: createdFilterBetween })
      .set('Authorization', `Bearer ${manageToken}`);

    expect(afterCreated.status).toBe(200);
    expect(afterCreated.body.data.map((row: { id: string }) => row.id)).toContain(newerCreatedDelivery.id);
    expect(afterCreated.body.data.map((row: { id: string }) => row.id)).not.toContain(oldCreatedDelivery.id);
  });

  it('retries 5xx responses according to the scheduler and then records success', async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; rawBody: string }> = [];
    let responseStatus = 500;
    const retryingUrl = await startWebhookListener((req, rawBody, res) => {
      received.push({ headers: req.headers, rawBody });
      res.statusCode = responseStatus;
      res.end(responseStatus === 500 ? 'retry me' : 'accepted after retry');
    });

    const subscription = await createSubscription(retryingUrl);
    responseStatus = 500;
    const created = await createDocument('Webhook 5xx retry document');
    expect(created.status).toBe(201);

    const failed = await waitForDelivery(subscription.body.id, 'failed');
    expect(failed).toEqual(expect.objectContaining({
      attempt_number: 1,
      response_status: 500,
      response_excerpt: 'retry me',
      next_attempt_at: expect.any(String),
    }));

    responseStatus = 202;
    await WebhookService.processDueRetries({ now: new Date('2999-01-01T00:00:00.000Z') });

    const success = await waitForDelivery(subscription.body.id, 'success');
    expect(success).toEqual(expect.objectContaining({
      attempt_number: 2,
      response_status: 202,
      response_excerpt: 'accepted after retry',
      next_attempt_at: null,
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'failed',
          response_status: 500,
          response_excerpt: 'retry me',
        }),
        expect.objectContaining({
          attempt_number: 2,
          status: 'success',
          response_status: 202,
          response_excerpt: 'accepted after retry',
        }),
      ],
    }));
    expect(received).toHaveLength(2);
    expect(received[0]!.headers['ship-idempotency-key']).toBe(received[1]!.headers['ship-idempotency-key']);
  });

  it('waits at least 1s, 4s, and 16s before retrying transient 5xx failures', async () => {
    const baseRetryDelaysMs = [1_000, 4_000, 16_000];
    let requestCount = 0;
    const observedKeys: unknown[] = [];
    const retryingUrl = await startWebhookListener((req, _rawBody, res) => {
      requestCount += 1;
      observedKeys.push(req.headers['ship-idempotency-key']);
      res.statusCode = requestCount <= 3 ? 500 : 202;
      res.end(requestCount <= 3 ? `retry ${requestCount}` : 'accepted after three retries');
    });

    const subscription = await createSubscription(retryingUrl);
    const created = await createDocument('Webhook deterministic retry threshold document');
    expect(created.status).toBe(201);

    let delivery = await waitForDelivery(subscription.body.id, 'failed');
    for (const [index, baseDelayMs] of baseRetryDelaysMs.entries()) {
      const nextAttemptAt = new Date(delivery.next_attempt_at);
      const attemptedAt = new Date(delivery.attempted_at);
      expect(nextAttemptAt.getTime() - attemptedAt.getTime()).toBeGreaterThanOrEqual(baseDelayMs);

      const processedEarly = await WebhookService.processDueRetries({
        now: new Date(nextAttemptAt.getTime() - 1),
      });
      expect(processedEarly).toBe(0);
      expect(requestCount).toBe(index + 1);

      const processedDue = await WebhookService.processDueRetries({ now: nextAttemptAt });
      expect(processedDue).toBe(1);
      delivery = index === baseRetryDelaysMs.length - 1
        ? await waitForDelivery(subscription.body.id, 'success')
        : await getDelivery(subscription.body.id);
      expect(delivery.attempt_number).toBe(index + 2);
    }

    expect(delivery).toEqual(expect.objectContaining({
      status: 'success',
      attempt_number: 4,
      response_status: 202,
      response_excerpt: 'accepted after three retries',
    }));
    expect(requestCount).toBe(4);
    expect(new Set(observedKeys).size).toBe(1);
  });

  it('retries timeout failures through the scheduler', async () => {
    let requestCount = 0;
    let shouldTimeout = true;
    const timeoutUrl = await startWebhookListener((_req, _rawBody, res) => {
      requestCount += 1;
      if (shouldTimeout) return;
      res.statusCode = 202;
      res.end('accepted after timeout');
    });

    const subscription = await createSubscription(timeoutUrl);
    const created = await createDocument('Webhook timeout retry document');
    expect(created.status).toBe(201);

    const failed = await waitForDelivery(subscription.body.id, 'failed', 3000);
    expect(failed).toEqual(expect.objectContaining({
      attempt_number: 1,
      error_message: 'Webhook delivery timed out',
      next_attempt_at: expect.any(String),
    }));

    shouldTimeout = false;
    await WebhookService.processDueRetries({ now: new Date('2999-01-01T00:00:00.000Z') });

    const success = await waitForDelivery(subscription.body.id, 'success');
    expect(success).toEqual(expect.objectContaining({
      attempt_number: 2,
      response_status: 202,
      response_excerpt: 'accepted after timeout',
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'failed',
          error_message: 'Webhook delivery timed out',
        }),
        expect.objectContaining({
          attempt_number: 2,
          status: 'success',
          response_status: 202,
        }),
      ],
    }));
    expect(requestCount).toBe(2);
  });

  it('dead-letters non-429 4xx responses immediately', async () => {
    const failingUrl = await startWebhookListener((_req, _rawBody, res) => {
      res.statusCode = 400;
      res.end('bad request');
    });

    const subscription = await createSubscription(failingUrl);
    const created = await createDocument('Webhook 4xx DLQ document');
    expect(created.status).toBe(201);

    const dlq = await waitForDelivery(subscription.body.id, 'dlq');
    expect(dlq).toEqual(expect.objectContaining({
      attempt_number: 1,
      response_status: 400,
      response_excerpt: 'bad request',
      next_attempt_at: null,
    }));
  });

  it('treats 429 responses as retryable subscriber backoff signals', async () => {
    let responseStatus = 429;
    const throttledUrl = await startWebhookListener((_req, _rawBody, res) => {
      res.statusCode = responseStatus;
      res.end(responseStatus === 429 ? 'slow down' : 'accepted after throttling');
    });

    const subscription = await createSubscription(throttledUrl);
    const created = await createDocument('Webhook 429 retry document');
    expect(created.status).toBe(201);

    const failed = await waitForDelivery(subscription.body.id, 'failed');
    expect(failed).toEqual(expect.objectContaining({
      attempt_number: 1,
      response_status: 429,
      response_excerpt: 'slow down',
      next_attempt_at: expect.any(String),
    }));

    responseStatus = 202;
    await WebhookService.processDueRetries({ now: new Date('2999-01-01T00:00:00.000Z') });

    const success = await waitForDelivery(subscription.body.id, 'success');
    expect(success).toEqual(expect.objectContaining({
      attempt_number: 2,
      response_status: 202,
      response_excerpt: 'accepted after throttling',
      next_attempt_at: null,
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'failed',
          response_status: 429,
        }),
        expect.objectContaining({
          attempt_number: 2,
          status: 'success',
          response_status: 202,
        }),
      ],
    }));
  });

  it('dead-letters retryable failures after the final 30m retry fails', async () => {
    const receivedKeys: unknown[] = [];
    let responseStatus = 503;
    const failingUrl = await startWebhookListener((req, _rawBody, res) => {
      receivedKeys.push(req.headers['ship-idempotency-key']);
      res.statusCode = responseStatus;
      res.end(responseStatus === 503 ? 'still down' : 'replayed after final DLQ');
    });

    const subscription = await createSubscription(failingUrl);
    const created = await createDocument('Webhook final retry DLQ document');
    expect(created.status).toBe(201);
    let failed = await waitForDelivery(subscription.body.id, 'failed');

    for (let i = 0; i < 5; i += 1) {
      const processed = await WebhookService.processDueRetries({ now: new Date(failed.next_attempt_at) });
      expect(processed).toBe(1);
      failed = await getDelivery(subscription.body.id);
      expect(failed).toEqual(expect.objectContaining({
        status: 'failed',
        attempt_number: i + 2,
        next_attempt_at: expect.any(String),
      }));
    }

    const finalRetryAt = new Date(failed.next_attempt_at);
    const sixthAttemptedAt = new Date(failed.attempted_at);
    expect(finalRetryAt.getTime() - sixthAttemptedAt.getTime()).toBeGreaterThanOrEqual(30 * 60_000);

    const processedFinalRetry = await WebhookService.processDueRetries({ now: finalRetryAt });
    expect(processedFinalRetry).toBe(1);

    const dlq = await waitForDelivery(subscription.body.id, 'dlq');
    expect(dlq).toEqual(expect.objectContaining({
      attempt_number: 7,
      response_status: 503,
      response_excerpt: 'still down',
      next_attempt_at: null,
    }));
    expect(dlq.attempts).toHaveLength(7);
    expect(dlq.attempts.map((attempt: { attempt_number: number }) => attempt.attempt_number))
      .toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(dlq.attempts.every((attempt: { status: string; response_status: number }) => (
      (attempt.status === 'failed' || attempt.status === 'dlq') && attempt.response_status === 503
    ))).toBe(true);

    responseStatus = 202;
    const replay = await request(app)
      .post(`/api/v1/webhooks/deliveries/${dlq.id}/replay`)
      .set('Authorization', `Bearer ${manageToken}`);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(expect.objectContaining({
      id: dlq.id,
      attempt_number: 8,
      status: 'success',
      response_status: 202,
      response_excerpt: 'replayed after final DLQ',
    }));
    expect(new Set(receivedKeys).size).toBe(1);
  });

  it('replays a failed delivery with the original idempotency key', async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; rawBody: string }> = [];
    let responseStatus = 400;
    const replayUrl = await startWebhookListener((req, rawBody, res) => {
      received.push({ headers: req.headers, rawBody });
      res.statusCode = responseStatus;
      res.end(responseStatus === 400 ? 'dead letter' : 'replayed');
    });

    const subscription = await createSubscription(replayUrl);
    const created = await createDocument('Webhook replay document');
    expect(created.status).toBe(201);

    const dlq = await waitForDelivery(subscription.body.id, 'dlq');
    responseStatus = 202;

    const replay = await request(app)
      .post(`/api/v1/webhooks/deliveries/${dlq.id}/replay`)
      .set('Authorization', `Bearer ${manageToken}`);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(expect.objectContaining({
      id: dlq.id,
      attempt_number: 2,
      status: 'success',
      next_attempt_at: null,
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'dlq',
          response_status: 400,
          response_excerpt: 'dead letter',
        }),
        expect.objectContaining({
          attempt_number: 2,
          status: 'success',
          response_status: 202,
          response_excerpt: 'replayed',
        }),
      ],
    }));

    const success = await waitForDelivery(subscription.body.id, 'success');
    expect(success.attempt_number).toBe(2);
    expect(success.attempts).toHaveLength(2);
    expect(received).toHaveLength(2);
    expect(received[0]!.headers['ship-idempotency-key']).toBe(received[1]!.headers['ship-idempotency-key']);
  });

  it('scopes public webhook management to the authenticated OAuth app', async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; rawBody: string }> = [];
    const failingUrl = await startWebhookListener((req, rawBody, res) => {
      received.push({ headers: req.headers, rawBody });
      res.statusCode = 400;
      res.end('owned by first app');
    });
    const otherUrl = await startWebhookListener((_req, _rawBody, res) => {
      res.statusCode = 202;
      res.end('owned by second app');
    });

    const firstSubscription = await createSubscription(failingUrl);
    expect(firstSubscription.status).toBe(201);
    const secondSubscription = await createSubscription(otherUrl, otherManageToken);
    expect(secondSubscription.status).toBe(201);

    const firstList = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${manageToken}`);
    expect(firstList.status).toBe(200);
    expect(firstList.body.data.map((subscription: { id: string }) => subscription.id))
      .toContain(firstSubscription.body.id);
    expect(firstList.body.data.map((subscription: { id: string }) => subscription.id))
      .not.toContain(secondSubscription.body.id);

    const secondList = await request(app)
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${otherManageToken}`);
    expect(secondList.status).toBe(200);
    expect(secondList.body.data.map((subscription: { id: string }) => subscription.id))
      .toContain(secondSubscription.body.id);
    expect(secondList.body.data.map((subscription: { id: string }) => subscription.id))
      .not.toContain(firstSubscription.body.id);

    const wrongAppRotate = await request(app)
      .post(`/api/v1/webhooks/${firstSubscription.body.id}/rotate`)
      .set('Authorization', `Bearer ${otherManageToken}`);
    expect(wrongAppRotate.status).toBe(404);

    const wrongAppUpdate = await request(app)
      .patch(`/api/v1/webhooks/${firstSubscription.body.id}`)
      .set('Authorization', `Bearer ${otherManageToken}`)
      .send({ active: false });
    expect(wrongAppUpdate.status).toBe(404);

    const wrongAppDelete = await request(app)
      .delete(`/api/v1/webhooks/${firstSubscription.body.id}`)
      .set('Authorization', `Bearer ${otherManageToken}`);
    expect(wrongAppDelete.status).toBe(404);

    const created = await createDocument('Webhook cross-app isolation document');
    expect(created.status).toBe(201);
    const dlq = await waitForDelivery(firstSubscription.body.id, 'dlq');
    expect(received).toHaveLength(1);

    const wrongAppDeliveries = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 100 })
      .set('Authorization', `Bearer ${otherManageToken}`);
    expect(wrongAppDeliveries.status).toBe(200);
    expect(wrongAppDeliveries.body.data.map((delivery: { id: string }) => delivery.id))
      .not.toContain(dlq.id);

    const wrongAppReplay = await request(app)
      .post(`/api/v1/webhooks/deliveries/${dlq.id}/replay`)
      .set('Authorization', `Bearer ${otherManageToken}`);
    expect(wrongAppReplay.status).toBe(404);
    expect(received).toHaveLength(1);
  });

  it('retries with the delivery recorded signing secret version after rotation', async () => {
    const received: Array<{ headers: http.IncomingHttpHeaders; rawBody: string }> = [];
    let responseStatus = 500;
    const rotatingUrl = await startWebhookListener((req, rawBody, res) => {
      received.push({ headers: req.headers, rawBody });
      res.statusCode = responseStatus;
      res.end(responseStatus === 500 ? 'retry after rotate' : 'accepted after rotate');
    });

    const subscription = await createSubscription(rotatingUrl);
    const originalSecret = subscription.body.signing_secret;
    const created = await createDocument('Webhook rotated secret retry document');
    expect(created.status).toBe(201);
    await waitForDelivery(subscription.body.id, 'failed');

    const rotated = await request(app)
      .post(`/api/v1/webhooks/${subscription.body.id}/rotate`)
      .set('Authorization', `Bearer ${manageToken}`);
    expect(rotated.status).toBe(200);

    responseStatus = 202;
    await WebhookService.processDueRetries({ now: new Date('2999-01-01T00:00:00.000Z') });

    const success = await waitForDelivery(subscription.body.id, 'success');
    expect(success).toEqual(expect.objectContaining({
      attempt_number: 2,
      signing_secret_version: 1,
      response_status: 202,
      attempts: [
        expect.objectContaining({
          attempt_number: 1,
          status: 'failed',
          response_status: 500,
        }),
        expect.objectContaining({
          attempt_number: 2,
          status: 'success',
          response_status: 202,
        }),
      ],
    }));
    expect(received).toHaveLength(2);

    const retrySignature = String(received[1]!.headers['ship-signature']);
    expect(verifySignature(received[1]!.rawBody, retrySignature, originalSecret)).toBe(true);
    expect(verifySignature(received[1]!.rawBody, retrySignature, rotated.body.signing_secret)).toBe(false);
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

  async function issueToken(token: string, scopes: string[], tokenClientId = clientId): Promise<void> {
    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, workspace_id, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour')`,
      [hashOAuthToken(token), tokenClientId, userId, workspaceId, scopes]
    );
  }

  async function createSubscription(targetUrl: string, token = manageToken) {
    return request(app)
      .post('/api/v1/webhooks')
      .set('Authorization', `Bearer ${token}`)
      .send({
        target_url: targetUrl,
        event_types: ['document.created'],
      });
  }

  async function createDocument(title: string) {
    return request(app)
      .post('/api/v1/documents')
      .set('Authorization', `Bearer ${manageToken}`)
      .send({ title });
  }

  async function waitForDelivery(subscriptionId: string, status: string, timeoutMs = 2500): Promise<any> {
    return waitFor(async () => {
      const deliveries = await request(app)
        .get('/api/v1/webhooks/deliveries')
        .query({ limit: 100 })
        .set('Authorization', `Bearer ${manageToken}`);
      expect(deliveries.status).toBe(200);
      return deliveries.body.data.find((row: { webhook_subscription_id: string; status: string }) => (
        row.webhook_subscription_id === subscriptionId && row.status === status
      ));
    }, timeoutMs);
  }

  async function getDelivery(subscriptionId: string): Promise<any> {
    const deliveries = await request(app)
      .get('/api/v1/webhooks/deliveries')
      .query({ limit: 100 })
      .set('Authorization', `Bearer ${manageToken}`);
    expect(deliveries.status).toBe(200);
    const delivery = deliveries.body.data.find((row: { webhook_subscription_id: string }) => (
      row.webhook_subscription_id === subscriptionId
    ));
    expect(delivery).toBeTruthy();
    return delivery;
  }

  async function startWebhookListener(
    handler: (req: http.IncomingMessage, rawBody: string, res: http.ServerResponse) => void
  ): Promise<string> {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        handler(req, Buffer.concat(chunks).toString('utf8'), res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    testListeners.push(server);
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to start webhook test listener');
    }
    return `http://127.0.0.1:${address.port}/ship-webhook`;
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

function platformEvent(type: PlatformEventType, workspaceId: string, userId: string): PlatformEvent {
  const now = new Date().toISOString();
  const document = {
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    document_type: 'wiki',
    title: `${type} document`,
    visibility: 'workspace' as const,
    created_by: userId,
    created_at: now,
    updated_at: now,
  };
  const documentIdentity = {
    id: document.id,
    workspace_id: document.workspace_id,
    document_type: document.document_type,
    title: document.title,
  };
  const issue = {
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    title: `${type} issue`,
    ticket_number: 25,
    state: 'todo' as const,
    priority: 'medium' as const,
    assignee_id: userId,
    sprint_id: null,
    project_id: null,
    created_at: now,
    updated_at: now,
  };
  const issueIdentity = {
    id: issue.id,
    workspace_id: issue.workspace_id,
    title: issue.title,
    ticket_number: issue.ticket_number,
  };
  const sprint = {
    id: crypto.randomUUID(),
    workspace_id: workspaceId,
    title: `${type} sprint`,
    sprint_number: 25,
    status: 'active' as const,
    project_id: null,
    start_date: '2026-06-01',
    end_date: '2026-06-12',
    created_at: now,
    updated_at: now,
  };

  const base = {
    id: crypto.randomUUID(),
    schema_version: 1 as const,
    occurred_at: now,
  };

  switch (type) {
    case 'document.created':
      return { ...base, type, data: { document } };
    case 'document.updated':
      return { ...base, type, data: { document, changed_fields: ['title'], updated_by: userId } };
    case 'document.deleted':
      return { ...base, type, data: { document: documentIdentity, deleted_by: userId, deleted_at: now } };
    case 'issue.created':
      return { ...base, type, data: { issue } };
    case 'issue.assigned':
      return {
        ...base,
        type,
        data: {
          issue: issueIdentity,
          previous_assignee_id: null,
          assignee_id: userId,
          assigned_by: userId,
          assigned_at: now,
        },
      };
    case 'issue.status_changed':
      return {
        ...base,
        type,
        data: {
          issue: issueIdentity,
          previous_status: 'backlog',
          status: 'todo',
          changed_by: userId,
          changed_at: now,
        },
      };
    case 'sprint.started':
      return { ...base, type, data: { sprint, started_by: userId, started_at: now } };
    case 'sprint.completed':
      return { ...base, type, data: { sprint: { ...sprint, status: 'completed' }, completed_by: userId, completed_at: now } };
  }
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
