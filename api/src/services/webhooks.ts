import crypto from 'crypto';
import dns from 'dns/promises';
import http from 'http';
import https from 'https';
import net from 'net';
import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { inProcessEventBus } from '../platform/events/InProcessEventBus.js';
import {
  REQUIRED_EVENT_TYPES,
  type PlatformEvent,
  type PlatformEventType,
} from '../platform/events/EventRegistry.js';
import type { StableDocumentCursor } from '../platform/pagination/cursor.js';
import { InProcessWebhookRetryScheduler, WebhookRetrySchedule } from './webhook-retry-scheduler.js';

const SECRET_PREFIX = 'whsec_';
const SIGNATURE_HEADER = 'Ship-Signature';
const DELIVERY_TIMEOUT_MS = 1500;
const DNS_TIMEOUT_MS = 1000;
const RESPONSE_EXCERPT_LIMIT = 4096;
const MAX_WEBHOOK_REDIRECTS = 3;
const WEBHOOK_RETRY_BATCH_SIZE = 25;

type SupportedWebhookEventType = PlatformEventType;

type EncryptedSecret = {
  ciphertext: string;
  keyId: string;
};

type WebhookSubscriptionRow = {
  id: string;
  workspace_id: string;
  oauth_app_id: string | null;
  target_url: string;
  event_types: string[];
  signing_secret_ciphertext: string;
  signing_secret_key_id: string;
  signing_secret_version: number;
  signing_secret_fingerprint: string;
  signing_secret_hash: string;
  active: boolean;
  created_at: Date;
  updated_at: Date;
};

type WebhookSubscriptionCursorRow = WebhookSubscriptionRow & {
  created_at_cursor: string;
};

type PendingWebhookDelivery = {
  deliveryId: string;
  targetUrl: string;
  event: PlatformEvent;
  signingSecretCiphertext: string;
  signingSecretKeyId: string;
  webhookSubscriptionId: string;
};

type ValidatedWebhookTarget = {
  url: URL;
  address: string;
};

type WebhookHttpResponse = {
  status: number;
  ok: boolean;
  excerpt: string;
};

type WebhookDeliveryStatus = 'pending' | 'success' | 'failed' | 'dlq';

type WebhookDeliveryAttemptOptions = {
  expectedStatus?: WebhookDeliveryStatus;
  dueAtOrBefore?: Date;
  incrementAttemptNumberOnCompletion?: boolean;
};

type WebhookAppScope = {
  oauthAppId?: string;
};

type WebhookDeliveryRow = {
  id: string;
  workspace_id: string;
  webhook_subscription_id: string;
  webhook_event_id: string;
  signing_secret_version: number;
  signing_secret_ciphertext: string;
  signing_secret_key_id: string;
  attempt_number: number;
  status: WebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: Date;
  next_attempt_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  event_type: string;
  platform_event_id: string;
  idempotency_key: string;
  payload: PlatformEvent;
  attempts?: WebhookDeliveryAttemptDto[];
};

type WebhookDeliveryCursorRow = WebhookDeliveryRow & {
  attempted_at_cursor: string;
};

export type CreateWebhookSubscriptionInput = {
  workspaceId: string;
  oauthAppId: string;
  userId: string;
  targetUrl: string;
  eventTypes: string[];
};

export type UpdateWebhookSubscriptionInput = {
  workspaceId: string;
  subscriptionId: string;
  targetUrl?: string;
  eventTypes?: string[];
  active?: boolean;
  scope?: WebhookAppScope;
};

export type WebhookSubscriptionDto = {
  id: string;
  target_url: string;
  event_types: string[];
  active: boolean;
  signing_secret_fingerprint: string;
  signing_secret_version: number;
  created_at: string;
  updated_at: string;
};

export type CreatedWebhookSubscriptionDto = WebhookSubscriptionDto & {
  signing_secret: string;
};

export type WebhookDeliveryDto = {
  id: string;
  webhook_subscription_id: string;
  webhook_event_id: string;
  platform_event_id: string;
  idempotency_key: string;
  event_type: string;
  signing_secret_version: number;
  attempt_number: number;
  status: WebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  next_attempt_at: string | null;
  completed_at: string | null;
  attempts: WebhookDeliveryAttemptDto[];
};

export type WebhookDeliveryAttemptDto = {
  id: string;
  attempt_number: number;
  status: WebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  completed_at: string | null;
};

export type WebhookSubscriptionPage = {
  subscriptions: WebhookSubscriptionDto[];
  nextCursorSource: StableDocumentCursor | null;
};

export type WebhookDeliveryPage = {
  deliveries: WebhookDeliveryDto[];
  nextCursorSource: StableDocumentCursor | null;
};

let subscribed = false;
let retryScheduler: InProcessWebhookRetryScheduler | null = null;

export class WebhookService {
  static initializeEventDelivery(): void {
    if (subscribed) return;
    inProcessEventBus.subscribeAll(async (event) => {
      await WebhookService.enqueueDeliveries(event);
    });
    subscribed = true;

    if (process.env.NODE_ENV !== 'test') {
      WebhookService.startRetryScheduler();
    }
  }

  static startRetryScheduler(): void {
    if (retryScheduler) return;
    retryScheduler = new InProcessWebhookRetryScheduler(async () => {
      await WebhookService.processDueRetries();
    });
    retryScheduler.start();
  }

  static stopRetryScheduler(): void {
    retryScheduler?.stop();
    retryScheduler = null;
  }

  static async createSubscription(
    input: CreateWebhookSubscriptionInput
  ): Promise<CreatedWebhookSubscriptionDto> {
    const eventTypes = normalizeEventTypes(input.eventTypes);
    await validateWebhookTarget(input.targetUrl);

    const secret = generateSigningSecret();
    const encrypted = encryptSigningSecret(secret);
    const result = await pool.query<WebhookSubscriptionRow>(
      `INSERT INTO webhook_subscriptions (
         workspace_id, oauth_app_id, created_by_user_id, target_url, event_types,
         signing_secret_ciphertext, signing_secret_key_id, signing_secret_version,
         signing_secret_fingerprint, signing_secret_hash
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9)
       RETURNING *`,
      [
        input.workspaceId,
        input.oauthAppId,
        input.userId,
        input.targetUrl,
        eventTypes,
        encrypted.ciphertext,
        encrypted.keyId,
        fingerprintSecret(secret),
        hashSecret(secret),
      ]
    );

    const subscription = result.rows[0];
    if (!subscription) {
      throw new Error('Webhook subscription creation did not return a row');
    }

    return {
      ...toSubscriptionDto(subscription),
      signing_secret: secret,
    };
  }

  static async listSubscriptions(
    workspaceId: string,
    scope: WebhookAppScope = {}
  ): Promise<WebhookSubscriptionDto[]> {
    const result = await pool.query<WebhookSubscriptionRow>(
      `SELECT *
       FROM webhook_subscriptions
       WHERE workspace_id = $1
         AND ($2::uuid IS NULL OR oauth_app_id = $2)
       ORDER BY created_at DESC, id DESC`,
      [workspaceId, scope.oauthAppId ?? null]
    );

    return result.rows.map(toSubscriptionDto);
  }

  static async listSubscriptionsPage(input: {
    workspaceId: string;
    limit: number;
    cursor?: StableDocumentCursor;
    scope?: WebhookAppScope;
  }): Promise<WebhookSubscriptionPage> {
    const params: unknown[] = [input.workspaceId, input.scope?.oauthAppId ?? null];
    let query = `SELECT *,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
       FROM webhook_subscriptions
       WHERE workspace_id = $1
         AND ($2::uuid IS NULL OR oauth_app_id = $2)`;

    if (input.cursor) {
      params.push(input.cursor.timestamp, input.cursor.id);
      query += ` AND (created_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }

    params.push(input.limit + 1);
    query += ` ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;

    const result = await pool.query<WebhookSubscriptionCursorRow>(
      query,
      params
    );

    const rows = result.rows.slice(0, input.limit);
    const extra = result.rows[input.limit];

    return {
      subscriptions: rows.map(toSubscriptionDto),
      nextCursorSource: extra ? subscriptionCursor(rows.at(-1) ?? extra) : null,
    };
  }

  static async rotateSigningSecret(
    workspaceId: string,
    subscriptionId: string,
    scope: WebhookAppScope = {}
  ): Promise<CreatedWebhookSubscriptionDto | null> {
    const secret = generateSigningSecret();
    const encrypted = encryptSigningSecret(secret);
    const result = await pool.query<WebhookSubscriptionRow>(
      `UPDATE webhook_subscriptions
       SET signing_secret_ciphertext = $4,
           signing_secret_key_id = $5,
           signing_secret_version = signing_secret_version + 1,
           signing_secret_fingerprint = $6,
           signing_secret_hash = $7,
           updated_at = now()
       WHERE workspace_id = $1
         AND id = $2
         AND ($3::uuid IS NULL OR oauth_app_id = $3)
       RETURNING *`,
      [
        workspaceId,
        subscriptionId,
        scope.oauthAppId ?? null,
        encrypted.ciphertext,
        encrypted.keyId,
        fingerprintSecret(secret),
        hashSecret(secret),
      ]
    );

    const subscription = result.rows[0];
    if (!subscription) return null;

    return {
      ...toSubscriptionDto(subscription),
      signing_secret: secret,
    };
  }

  static async updateSubscription(
    input: UpdateWebhookSubscriptionInput
  ): Promise<WebhookSubscriptionDto | null> {
    if (input.targetUrl === undefined && input.eventTypes === undefined && input.active === undefined) {
      throw new Error('At least one webhook subscription field is required');
    }

    const targetUrl = input.targetUrl?.trim();
    if (targetUrl !== undefined) {
      await validateWebhookTarget(targetUrl);
    }

    const eventTypes = input.eventTypes === undefined ? undefined : normalizeEventTypes(input.eventTypes);
    const result = await pool.query<WebhookSubscriptionRow>(
      `UPDATE webhook_subscriptions
       SET target_url = COALESCE($4::text, target_url),
           event_types = COALESCE($5::text[], event_types),
           active = COALESCE($6::boolean, active),
           updated_at = now()
       WHERE workspace_id = $1
         AND id = $2
         AND ($3::uuid IS NULL OR oauth_app_id = $3)
       RETURNING *`,
      [
        input.workspaceId,
        input.subscriptionId,
        input.scope?.oauthAppId ?? null,
        targetUrl ?? null,
        eventTypes ?? null,
        input.active ?? null,
      ]
    );

    const subscription = result.rows[0];
    return subscription ? toSubscriptionDto(subscription) : null;
  }

  static async deleteSubscription(
    workspaceId: string,
    subscriptionId: string,
    scope: WebhookAppScope = {}
  ): Promise<boolean> {
    const result = await pool.query(
      `DELETE FROM webhook_subscriptions
       WHERE workspace_id = $1
         AND id = $2
         AND ($3::uuid IS NULL OR oauth_app_id = $3)`,
      [workspaceId, subscriptionId, scope.oauthAppId ?? null]
    );

    return (result.rowCount ?? 0) > 0;
  }

  static async listDeliveries(
    workspaceId: string,
    limit = 50,
    statuses: WebhookDeliveryStatus[] = [],
    scope: WebhookAppScope = {}
  ): Promise<WebhookDeliveryDto[]> {
    const result = await pool.query<WebhookDeliveryRow>(
      `WITH limited_deliveries AS (
         SELECT d.*, e.event_type, e.platform_event_id, e.idempotency_key
         FROM webhook_deliveries d
         JOIN webhook_events e ON e.id = d.webhook_event_id
         JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id
         WHERE d.workspace_id = $1
           AND (cardinality($3::text[]) = 0 OR d.status = ANY($3::text[]))
           AND ($4::uuid IS NULL OR s.oauth_app_id = $4)
         ORDER BY d.attempted_at DESC, d.id DESC
         LIMIT $2
       )
       SELECT d.*,
              COALESCE(a.attempts, '[]'::jsonb) AS attempts
       FROM limited_deliveries d
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(
                  jsonb_build_object(
                    'id', a.id,
                    'attempt_number', a.attempt_number,
                    'status', a.status,
                    'request_url', a.request_url,
                    'response_status', a.response_status,
                    'response_excerpt', a.response_excerpt,
                    'error_message', a.error_message,
                    'latency_ms', a.latency_ms,
                    'attempted_at', a.attempted_at,
                    'completed_at', a.completed_at
                  )
                  ORDER BY a.attempt_number ASC
                ) AS attempts
         FROM webhook_delivery_attempts a
         WHERE a.webhook_delivery_id = d.id
       ) a ON true
       ORDER BY d.attempted_at DESC, d.id DESC`,
      [workspaceId, limit, statuses, scope.oauthAppId ?? null]
    );

    return result.rows.map(toDeliveryDto);
  }

  static async listDeliveriesPage(input: {
    workspaceId: string;
    limit: number;
    statuses?: WebhookDeliveryStatus[];
    eventTypes?: string[];
    createdAfter?: Date;
    createdBefore?: Date;
    cursor?: StableDocumentCursor;
    scope?: WebhookAppScope;
  }): Promise<WebhookDeliveryPage> {
    const statuses = input.statuses ?? [];
    const eventTypes = input.eventTypes ?? [];
    const params: unknown[] = [
      input.workspaceId,
      input.limit + 1,
      statuses,
      input.scope?.oauthAppId ?? null,
      eventTypes,
      input.createdAfter ?? null,
      input.createdBefore ?? null,
    ];
    let cursorPredicate = '';
    if (input.cursor) {
      params.push(input.cursor.timestamp, input.cursor.id);
      cursorPredicate = `AND (d.attempted_at, d.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }

    const result = await pool.query<WebhookDeliveryCursorRow>(
      `WITH limited_deliveries AS (
         SELECT d.*, e.event_type, e.platform_event_id, e.idempotency_key,
                to_char(d.attempted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS attempted_at_cursor
         FROM webhook_deliveries d
         JOIN webhook_events e ON e.id = d.webhook_event_id
         JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id
         WHERE d.workspace_id = $1
           AND (cardinality($3::text[]) = 0 OR d.status = ANY($3::text[]))
           AND ($4::uuid IS NULL OR s.oauth_app_id = $4)
           AND (cardinality($5::text[]) = 0 OR e.event_type = ANY($5::text[]))
           AND ($6::timestamptz IS NULL OR d.attempted_at >= $6::timestamptz)
           AND ($7::timestamptz IS NULL OR d.attempted_at <= $7::timestamptz)
           ${cursorPredicate}
         ORDER BY d.attempted_at DESC, d.id DESC
         LIMIT $2
       )
       SELECT d.*,
              COALESCE(a.attempts, '[]'::jsonb) AS attempts
       FROM limited_deliveries d
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(
                  jsonb_build_object(
                    'id', a.id,
                    'attempt_number', a.attempt_number,
                    'status', a.status,
                    'request_url', a.request_url,
                    'response_status', a.response_status,
                    'response_excerpt', a.response_excerpt,
                    'error_message', a.error_message,
                    'latency_ms', a.latency_ms,
                    'attempted_at', a.attempted_at,
                    'completed_at', a.completed_at
                  )
                  ORDER BY a.attempt_number ASC
                ) AS attempts
         FROM webhook_delivery_attempts a
         WHERE a.webhook_delivery_id = d.id
       ) a ON true
       ORDER BY d.attempted_at DESC, d.id DESC`,
      params
    );

    const rows = result.rows.slice(0, input.limit);
    const extra = result.rows[input.limit];

    return {
      deliveries: rows.map(toDeliveryDto),
      nextCursorSource: extra ? deliveryCursor(rows.at(-1) ?? extra) : null,
    };
  }

  static async replayDelivery(
    workspaceId: string,
    deliveryId: string,
    scope: WebhookAppScope = {}
  ): Promise<WebhookDeliveryDto | null> {
    const delivery = await loadDeliveryForAttempt(workspaceId, deliveryId, scope);
    if (!delivery) return null;
    if (delivery.status === 'pending') return null;

    const delivered = await deliverToSubscription(toPendingDelivery(delivery), {
      expectedStatus: delivery.status,
      incrementAttemptNumberOnCompletion: true,
    });
    if (!delivered) return null;

    const updated = await loadDeliveryForAttempt(workspaceId, deliveryId, scope);
    return updated ? toDeliveryDto(updated) : null;
  }

  static async processDueRetries(options: { now?: Date; limit?: number } = {}): Promise<number> {
    const now = options.now ?? new Date();
    const result = await pool.query<WebhookDeliveryRow>(
      `SELECT d.*, e.event_type, e.payload, e.platform_event_id, e.idempotency_key
       FROM webhook_deliveries d
       JOIN webhook_events e ON e.id = d.webhook_event_id
       JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id
       WHERE d.status = 'failed'
         AND d.next_attempt_at IS NOT NULL
         AND d.next_attempt_at <= $1
         AND s.active = TRUE
       ORDER BY d.next_attempt_at ASC, d.id ASC
       LIMIT $2
       FOR UPDATE OF d SKIP LOCKED`,
      [now, options.limit ?? WEBHOOK_RETRY_BATCH_SIZE]
    );

    let processed = 0;
    for (const delivery of result.rows) {
      const delivered = await deliverToSubscription(toPendingDelivery(delivery), {
        expectedStatus: 'failed',
        dueAtOrBefore: now,
        incrementAttemptNumberOnCompletion: true,
      });
      if (delivered) processed += 1;
    }

    return processed;
  }

  private static async enqueueDeliveries(event: PlatformEvent): Promise<void> {
    const workspaceId = getEventWorkspaceId(event);
    const subscriptions = await pool.query<WebhookSubscriptionRow>(
      `SELECT *
       FROM webhook_subscriptions
       WHERE workspace_id = $1
         AND active = TRUE
         AND $2 = ANY(event_types)
       ORDER BY created_at ASC`,
      [workspaceId, event.type]
    );

    if (subscriptions.rows.length === 0) return;

    const eventRow = await pool.query<{ id: string }>(
      `INSERT INTO webhook_events (workspace_id, event_type, platform_event_id, idempotency_key, payload)
       VALUES ($1, $2, $3::uuid, $4::text, $5::jsonb)
       ON CONFLICT (platform_event_id) DO UPDATE SET payload = EXCLUDED.payload
       RETURNING id`,
      [workspaceId, event.type, event.id, event.id, JSON.stringify(event)]
    );
    const webhookEventId = eventRow.rows[0]?.id;
    if (!webhookEventId) {
      throw new Error('Webhook event creation did not return a row');
    }

    const pendingDeliveries = await Promise.all(subscriptions.rows.map((subscription) => (
      createPendingDelivery(subscription, webhookEventId)
    )));

    for (const pendingDelivery of pendingDeliveries) {
      queueWebhookDelivery(pendingDelivery, event);
    }
  }
}

async function createPendingDelivery(
  subscription: WebhookSubscriptionRow,
  webhookEventId: string
): Promise<Omit<PendingWebhookDelivery, 'event'>> {
  const attemptedAt = new Date();
  const delivery = await pool.query<{ id: string }>(
    `INSERT INTO webhook_deliveries (
       workspace_id, webhook_subscription_id, webhook_event_id,
       signing_secret_version, signing_secret_ciphertext, signing_secret_key_id,
       attempt_number, status, request_url, attempted_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, 1, 'pending', $7, $8)
     RETURNING id`,
    [
      subscription.workspace_id,
      subscription.id,
      webhookEventId,
      subscription.signing_secret_version,
      subscription.signing_secret_ciphertext,
      subscription.signing_secret_key_id,
      subscription.target_url,
      attemptedAt,
    ]
  );

  const deliveryId = delivery.rows[0]?.id;
  if (!deliveryId) {
    throw new Error('Webhook delivery creation did not return a row');
  }

  return {
    deliveryId,
    targetUrl: subscription.target_url,
    signingSecretCiphertext: subscription.signing_secret_ciphertext,
    signingSecretKeyId: subscription.signing_secret_key_id,
    webhookSubscriptionId: subscription.id,
  };
}

function queueWebhookDelivery(
  pendingDelivery: Omit<PendingWebhookDelivery, 'event'> | PendingWebhookDelivery,
  event?: PlatformEvent
): void {
  const queuedDelivery = {
    ...pendingDelivery,
    event: event ?? ('event' in pendingDelivery ? pendingDelivery.event : undefined),
  } as PendingWebhookDelivery;

  if (!queuedDelivery.event) {
    throw new Error('Webhook delivery event payload is required');
  }

  setImmediate(() => {
    void deliverToSubscription(queuedDelivery).catch((error) => {
      console.error('Unexpected webhook delivery failure:', error);
    });
  });
}

async function deliverToSubscription(
  pendingDelivery: PendingWebhookDelivery,
  options: WebhookDeliveryAttemptOptions = {}
): Promise<boolean> {
  return withDeliveryAdvisoryLock(pendingDelivery.deliveryId, async (client) => {
    const shouldStart = await shouldStartDeliveryAttempt(client, pendingDelivery.deliveryId, options);
    if (!shouldStart) return false;
    await deliverToSubscriptionWithLock(client, pendingDelivery, options);
    return true;
  });
}

async function deliverToSubscriptionWithLock(
  client: PoolClient,
  pendingDelivery: PendingWebhookDelivery,
  options: WebhookDeliveryAttemptOptions
): Promise<void> {
  const { deliveryId, event } = pendingDelivery;
  const attemptedAt = new Date();
  const started = attemptedAt.getTime();
  let response: WebhookHttpResponse;

  try {
    if (!options.incrementAttemptNumberOnCompletion) {
      await markDeliveryAttemptStarted(client, deliveryId);
    }
    const rawBody = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000);
    const secret = decryptSigningSecret({
      ciphertext: pendingDelivery.signingSecretCiphertext,
      keyId: pendingDelivery.signingSecretKeyId,
    });
    const signature = signWebhookPayload(secret, timestamp, rawBody);

    response = await sendSignedWebhookRequest(pendingDelivery.targetUrl, {
      headers: {
        'Content-Type': 'application/json',
        'Ship-Event': event.type,
        'Ship-Webhook-Id': pendingDelivery.webhookSubscriptionId,
        'Ship-Idempotency-Key': event.id,
        [SIGNATURE_HEADER]: signature,
      },
      rawBody,
    });
  } catch (error) {
    await markDeliveryFailure(client, deliveryId, {
      response: null,
      latencyMs: Date.now() - started,
      completedAt: new Date(),
      attemptedAt,
      errorMessage: errorToMessage(error),
      incrementAttemptNumber: options.incrementAttemptNumberOnCompletion === true,
    });
    return;
  }

  const completedAt = new Date();
  if (response.ok) {
    await markDeliverySuccess(client, deliveryId, response, Date.now() - started, completedAt, {
      attemptedAt,
      incrementAttemptNumber: options.incrementAttemptNumberOnCompletion === true,
    });
    return;
  }

  await markDeliveryFailure(client, deliveryId, {
    response,
    latencyMs: Date.now() - started,
    completedAt,
    attemptedAt,
    errorMessage: null,
    incrementAttemptNumber: options.incrementAttemptNumberOnCompletion === true,
  });
}

async function withDeliveryAdvisoryLock<T>(
  deliveryId: string,
  callback: (client: PoolClient) => Promise<T | false>
): Promise<T | false> {
  const client = await pool.connect();
  let lockAcquired = false;
  try {
    const lock = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)::bigint) AS acquired',
      [deliveryId]
    );
    lockAcquired = lock.rows[0]?.acquired === true;
    if (!lockAcquired) return false;

    return await callback(client);
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock(hashtext($1)::bigint)', [deliveryId]).catch((error) => {
        console.error('Webhook delivery lock release failed:', error);
      });
    }
    client.release();
  }
}

async function shouldStartDeliveryAttempt(
  client: PoolClient,
  deliveryId: string,
  options: WebhookDeliveryAttemptOptions
): Promise<boolean> {
  const current = await client.query<{
    status: WebhookDeliveryStatus;
    next_attempt_at: Date | null;
    active: boolean;
  }>(
    `SELECT d.status, d.next_attempt_at, s.active
     FROM webhook_deliveries d
     JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id
     WHERE d.id = $1`,
    [deliveryId]
  );
  const row = current.rows[0];
  if (!row) return false;
  if (row.status !== 'pending' && !row.active) return false;

  if (options.expectedStatus && row.status !== options.expectedStatus) return false;
  if (options.dueAtOrBefore) {
    if (row.status !== 'failed') return false;
    if (!row.next_attempt_at || row.next_attempt_at > options.dueAtOrBefore) return false;
  }

  return true;
}

async function loadDeliveryForAttempt(
  workspaceId: string,
  deliveryId: string,
  scope: WebhookAppScope = {}
): Promise<WebhookDeliveryRow | null> {
  const result = await pool.query<WebhookDeliveryRow>(
    `SELECT d.*, e.event_type, e.payload, e.platform_event_id, e.idempotency_key,
            COALESCE(
              jsonb_agg(
                jsonb_build_object(
                  'id', a.id,
                  'attempt_number', a.attempt_number,
                  'status', a.status,
                  'request_url', a.request_url,
                  'response_status', a.response_status,
                  'response_excerpt', a.response_excerpt,
                  'error_message', a.error_message,
                  'latency_ms', a.latency_ms,
                  'attempted_at', a.attempted_at,
                  'completed_at', a.completed_at
                )
                ORDER BY a.attempt_number ASC
              ) FILTER (WHERE a.id IS NOT NULL),
              '[]'::jsonb
            ) AS attempts
     FROM webhook_deliveries d
     JOIN webhook_events e ON e.id = d.webhook_event_id
     JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id
     LEFT JOIN webhook_delivery_attempts a ON a.webhook_delivery_id = d.id
     WHERE d.workspace_id = $1
       AND d.id = $2
       AND ($3::uuid IS NULL OR s.oauth_app_id = $3)
     GROUP BY d.id, e.id`,
    [workspaceId, deliveryId, scope.oauthAppId ?? null]
  );
  return result.rows[0] ?? null;
}

function toPendingDelivery(delivery: WebhookDeliveryRow): PendingWebhookDelivery {
  return {
    deliveryId: delivery.id,
    targetUrl: delivery.request_url,
    event: delivery.payload,
    signingSecretCiphertext: delivery.signing_secret_ciphertext,
    signingSecretKeyId: delivery.signing_secret_key_id,
    webhookSubscriptionId: delivery.webhook_subscription_id,
  };
}

async function markDeliveryAttemptStarted(client: PoolClient, deliveryId: string): Promise<void> {
  await client.query<never>(
    `UPDATE webhook_deliveries
     SET attempt_number = CASE
           WHEN status = 'failed' THEN attempt_number + 1
           ELSE attempt_number
         END,
         status = 'pending',
         response_status = NULL,
         response_excerpt = NULL,
         error_message = NULL,
         latency_ms = NULL,
         attempted_at = $2,
         next_attempt_at = NULL,
         completed_at = NULL
     WHERE id = $1`,
    [deliveryId, new Date()]
  );
}

async function markDeliverySuccess(
  client: PoolClient,
  deliveryId: string,
  response: WebhookHttpResponse,
  latencyMs: number,
  completedAt: Date,
  options: { attemptedAt?: Date; incrementAttemptNumber?: boolean } = {}
): Promise<void> {
  try {
    await client.query<never>('BEGIN');
    const result = await client.query<{
      workspace_id: string;
      webhook_subscription_id: string;
      webhook_event_id: string;
      attempt_number: number;
      request_url: string;
      attempted_at: Date;
    }>(
      `UPDATE webhook_deliveries
       SET status = 'success',
           attempt_number = CASE WHEN $6 THEN attempt_number + 1 ELSE attempt_number END,
           response_status = $2,
           response_excerpt = $3,
           error_message = NULL,
           latency_ms = $4,
           attempted_at = COALESCE($7::timestamptz, attempted_at),
           next_attempt_at = NULL,
           completed_at = $5
       WHERE id = $1
       RETURNING workspace_id, webhook_subscription_id, webhook_event_id,
                 attempt_number, request_url, attempted_at`,
      [
        deliveryId,
        response.status,
        response.excerpt,
        latencyMs,
        completedAt,
        options.incrementAttemptNumber === true,
        options.attemptedAt ?? null,
      ]
    );
    const delivery = result.rows[0];
    if (delivery) {
      await recordDeliveryAttempt(client, {
        deliveryId,
        workspaceId: delivery.workspace_id,
        webhookSubscriptionId: delivery.webhook_subscription_id,
        webhookEventId: delivery.webhook_event_id,
        attemptNumber: delivery.attempt_number,
        status: 'success',
        requestUrl: delivery.request_url,
        responseStatus: response.status,
        responseExcerpt: response.excerpt,
        errorMessage: null,
        latencyMs,
        attemptedAt: delivery.attempted_at,
        completedAt,
      });
    }
    await client.query<never>('COMMIT');
  } catch (error) {
    await client.query<never>('ROLLBACK').catch((rollbackError) => {
      console.error('Webhook delivery success rollback failed:', rollbackError);
    });
    throw error;
  }
}

async function markDeliveryFailure(
  client: PoolClient,
  deliveryId: string,
  failure: {
    response: WebhookHttpResponse | null;
    latencyMs: number;
    completedAt: Date;
    attemptedAt?: Date;
    errorMessage: string | null;
    incrementAttemptNumber?: boolean;
  }
): Promise<void> {
  try {
    await client.query<never>('BEGIN');
    const current = await client.query<{ attempt_number: number }>(
      `SELECT attempt_number
       FROM webhook_deliveries
       WHERE id = $1`,
      [deliveryId]
    );
    const previousAttemptNumber = current.rows[0]?.attempt_number ?? 1;
    const attemptNumber = previousAttemptNumber + (failure.incrementAttemptNumber ? 1 : 0);
    const retryable = isRetryableWebhookFailure(failure.response);
    const schedule = retryable && attemptNumber < 6
      ? new WebhookRetrySchedule().nextDelayForFailure(attemptNumber)
      : null;
    const shouldDlq = !retryable || !schedule;

    const result = await client.query<{
      workspace_id: string;
      webhook_subscription_id: string;
      webhook_event_id: string;
      attempt_number: number;
      request_url: string;
      attempted_at: Date;
    }>(
      `UPDATE webhook_deliveries
       SET status = $2,
           attempt_number = $9,
           response_status = $3,
           response_excerpt = $4,
           error_message = $5,
           latency_ms = $6,
           next_attempt_at = $7,
           completed_at = $8,
           attempted_at = COALESCE($10::timestamptz, attempted_at)
       WHERE id = $1
       RETURNING workspace_id, webhook_subscription_id, webhook_event_id,
                 attempt_number, request_url, attempted_at`,
      [
        deliveryId,
        shouldDlq ? 'dlq' : 'failed',
        failure.response?.status ?? null,
        failure.response?.excerpt ?? null,
        failure.errorMessage,
        failure.latencyMs,
        shouldDlq ? null : schedule.nextAttemptAt,
        failure.completedAt,
        attemptNumber,
        failure.attemptedAt ?? null,
      ]
    );
    const delivery = result.rows[0];
    if (delivery) {
      await recordDeliveryAttempt(client, {
        deliveryId,
        workspaceId: delivery.workspace_id,
        webhookSubscriptionId: delivery.webhook_subscription_id,
        webhookEventId: delivery.webhook_event_id,
        attemptNumber: delivery.attempt_number,
        status: shouldDlq ? 'dlq' : 'failed',
        requestUrl: delivery.request_url,
        responseStatus: failure.response?.status ?? null,
        responseExcerpt: failure.response?.excerpt ?? null,
        errorMessage: failure.errorMessage,
        latencyMs: failure.latencyMs,
        attemptedAt: delivery.attempted_at,
        completedAt: failure.completedAt,
      });
    }
    await client.query<never>('COMMIT');
  } catch (error) {
    await client.query<never>('ROLLBACK').catch((rollbackError) => {
      console.error('Webhook delivery failure rollback failed:', rollbackError);
    });
    throw error;
  }
}

async function recordDeliveryAttempt(client: PoolClient, attempt: {
  deliveryId: string;
  workspaceId: string;
  webhookSubscriptionId: string;
  webhookEventId: string;
  attemptNumber: number;
  status: WebhookDeliveryStatus;
  requestUrl: string;
  responseStatus: number | null;
  responseExcerpt: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
  attemptedAt: Date;
  completedAt: Date | null;
}): Promise<void> {
  await client.query<never>(
    `INSERT INTO webhook_delivery_attempts (
       workspace_id, webhook_delivery_id, webhook_subscription_id, webhook_event_id,
       attempt_number, status, request_url, response_status, response_excerpt,
       error_message, latency_ms, attempted_at, completed_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (webhook_delivery_id, attempt_number) DO NOTHING`,
    [
      attempt.workspaceId,
      attempt.deliveryId,
      attempt.webhookSubscriptionId,
      attempt.webhookEventId,
      attempt.attemptNumber,
      attempt.status,
      attempt.requestUrl,
      attempt.responseStatus,
      attempt.responseExcerpt,
      attempt.errorMessage,
      attempt.latencyMs,
      attempt.attemptedAt,
      attempt.completedAt,
    ]
  );
}

function isRetryableWebhookFailure(response: WebhookHttpResponse | null): boolean {
  if (!response) return true;
  // Treat 429 as retryable because subscribers are explicitly asking us to back off.
  return response.status === 429 || response.status >= 500;
}

export async function validateWebhookTarget(rawUrl: string): Promise<void> {
  await getValidatedWebhookTarget(rawUrl);
}

async function getValidatedWebhookTarget(rawUrl: string): Promise<ValidatedWebhookTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Webhook target_url must be a valid URL');
  }

  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Webhook target_url must use http or https');
  }

  const isProduction = process.env.NODE_ENV === 'production';
  if (isProduction && url.protocol !== 'https:') {
    throw new Error('Webhook target_url must use https in production');
  }

  if (url.username || url.password) {
    throw new Error('Webhook target_url must not contain credentials');
  }

  const host = url.hostname;
  const addresses = await resolveHostAddresses(host);
  const allowLocalhost = !isProduction && (
    isLocalhostName(host) || addresses.every(isLoopbackAddress)
  );

  for (const address of addresses) {
    if (isBlockedAddress(address) && !(allowLocalhost && isLoopbackAddress(address))) {
      throw new Error('Webhook target_url resolves to a blocked private or metadata address');
    }
  }

  const address = addresses[0];
  if (!address) {
    throw new Error('Webhook target_url host did not resolve');
  }

  return { url, address };
}

async function sendSignedWebhookRequest(
  rawUrl: string,
  request: { headers: Record<string, string>; rawBody: string }
): Promise<WebhookHttpResponse> {
  let nextUrl = rawUrl;

  for (let redirectCount = 0; redirectCount <= MAX_WEBHOOK_REDIRECTS; redirectCount += 1) {
    const target = await getValidatedWebhookTarget(nextUrl);
    const response = await sendWebhookRequestToValidatedTarget(target, request);
    const location = response.headers.location;

    if (!isRedirectStatus(response.status) || !location) {
      return {
        status: response.status,
        ok: response.status >= 200 && response.status < 300,
        excerpt: response.excerpt,
      };
    }

    nextUrl = new URL(location, target.url).toString();
  }

  throw new Error('Webhook target_url exceeded redirect limit');
}

async function sendWebhookRequestToValidatedTarget(
  target: ValidatedWebhookTarget,
  request: { headers: Record<string, string>; rawBody: string }
): Promise<WebhookHttpResponse & { headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const transport = target.url.protocol === 'https:' ? https : http;
    const body = Buffer.from(request.rawBody, 'utf8');
    const headers = {
      ...request.headers,
      Host: target.url.host,
      'Content-Length': String(body.length),
    };
    const requestOptions: http.RequestOptions & { servername?: string } = {
      protocol: target.url.protocol,
      hostname: target.address,
      port: target.url.port || (target.url.protocol === 'https:' ? 443 : 80),
      path: `${target.url.pathname}${target.url.search}`,
      method: 'POST',
      headers,
      timeout: DELIVERY_TIMEOUT_MS,
    };

    if (target.url.protocol === 'https:') {
      requestOptions.servername = target.url.hostname;
    }

    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      callback();
    };

    const req = transport.request(requestOptions, (res) => {
      let excerpt = '';
      res.setEncoding('utf8');

      res.on('data', (chunk: string) => {
        if (excerpt.length >= RESPONSE_EXCERPT_LIMIT) return;
        excerpt = capResponseExcerpt(`${excerpt}${chunk}`);
        if (excerpt.length >= RESPONSE_EXCERPT_LIMIT) {
          finish(() => {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
              headers: res.headers,
              excerpt,
            });
          });
        }
      });

      res.on('end', () => {
        finish(() => {
          resolve({
            status: res.statusCode ?? 0,
            ok: Boolean(res.statusCode && res.statusCode >= 200 && res.statusCode < 300),
            headers: res.headers,
            excerpt,
          });
        });
      });
    });

    req.on('timeout', () => {
      finish(() => {
        req.destroy();
        reject(new Error('Webhook delivery timed out'));
      });
    });

    req.on('error', (error) => {
      finish(() => reject(error));
    });

    req.write(body);
    req.end();
  });
}

function isRedirectStatus(status: number): boolean {
  return status === 301
    || status === 302
    || status === 303
    || status === 307
    || status === 308;
}

export function signWebhookPayload(secret: string, timestamp: number, rawBody: string): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

function normalizeEventTypes(eventTypes: string[]): SupportedWebhookEventType[] {
  const unique = [...new Set(eventTypes)];
  if (unique.length === 0) {
    throw new Error('At least one webhook event type is required');
  }
  for (const eventType of unique) {
    if (!(REQUIRED_EVENT_TYPES as readonly string[]).includes(eventType)) {
      throw new Error(`Unsupported webhook event type: ${eventType}`);
    }
  }
  return unique as SupportedWebhookEventType[];
}

function getEventWorkspaceId(event: PlatformEvent): string {
  switch (event.type) {
    case 'document.created':
    case 'document.updated':
      return event.data.document.workspace_id;
    case 'document.deleted':
      return event.data.document.workspace_id;
    case 'issue.created':
    case 'issue.assigned':
    case 'issue.status_changed':
      return event.data.issue.workspace_id;
    case 'sprint.started':
    case 'sprint.completed':
      return event.data.sprint.workspace_id;
  }
}

function generateSigningSecret(): string {
  return `${SECRET_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
}

function encryptSigningSecret(secret: string): EncryptedSecret {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key.value, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    keyId: key.id,
    ciphertext: Buffer.concat([iv, tag, ciphertext]).toString('base64url'),
  };
}

function decryptSigningSecret(encrypted: EncryptedSecret): string {
  const key = getEncryptionKey();
  if (encrypted.keyId !== key.id) {
    throw new Error('Webhook signing secret encryption key is unavailable');
  }
  const packed = Buffer.from(encrypted.ciphertext, 'base64url');
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key.value, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function getEncryptionKey(): { id: string; value: Buffer } {
  const configured = process.env.WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY;
  if (configured) {
    const key = parseConfiguredKey(configured);
    return { id: 'env:WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY:v1', value: key };
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY is required in production');
  }

  return {
    id: 'dev:session-secret-derived:v1',
    value: crypto
      .createHash('sha256')
      .update(process.env.SESSION_SECRET || 'dev-only-secret-do-not-use-in-production')
      .digest(),
  };
}

function parseConfiguredKey(value: string): Buffer {
  const trimmed = value.trim();
  const base64 = Buffer.from(trimmed, 'base64');
  if (base64.length === 32) return base64;
  const hex = Buffer.from(trimmed, 'hex');
  if (hex.length === 32) return hex;
  throw new Error('WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY must decode to 32 bytes');
}

function fingerprintSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

async function resolveHostAddresses(host: string): Promise<string[]> {
  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) return [host];

  const records = await withTimeout(
    dns.lookup(host, { all: true, verbatim: true }),
    DNS_TIMEOUT_MS,
    'Webhook target_url DNS lookup timed out'
  );
  if (records.length === 0) {
    throw new Error('Webhook target_url host did not resolve');
  }
  return records.map((record) => record.address);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isBlockedAddress(address: string): boolean {
  return isLoopbackAddress(address)
    || isPrivateAddress(address)
    || isLinkLocalAddress(address)
    || isMetadataAddress(address)
    || isUnspecifiedAddress(address);
}

function isLoopbackAddress(address: string): boolean {
  if (address === '::1') return true;
  const bytes = ipv4Bytes(address);
  return Boolean(bytes && bytes[0] === 127);
}

function isPrivateAddress(address: string): boolean {
  const bytes = ipv4Bytes(address);
  if (bytes) {
    return bytes[0] === 10
      || (bytes[0] === 172 && bytes[1] >= 16 && bytes[1] <= 31)
      || (bytes[0] === 192 && bytes[1] === 168);
  }
  const normalized = address.toLowerCase();
  return normalized.startsWith('fc') || normalized.startsWith('fd');
}

function isLinkLocalAddress(address: string): boolean {
  const bytes = ipv4Bytes(address);
  if (bytes) return bytes[0] === 169 && bytes[1] === 254;
  return address.toLowerCase().startsWith('fe80');
}

function isMetadataAddress(address: string): boolean {
  return address === '169.254.169.254';
}

function isUnspecifiedAddress(address: string): boolean {
  return address === '0.0.0.0' || address === '::';
}

function isLocalhostName(host: string): boolean {
  const normalized = host.toLowerCase();
  return normalized === 'localhost' || normalized.endsWith('.localhost');
}

function ipv4Bytes(address: string): [number, number, number, number] | null {
  const normalizedAddress = normalizeIpv4MappedAddress(address);
  if (net.isIP(normalizedAddress) !== 4) return null;
  const parts = normalizedAddress.split('.').map((part) => Number(part));
  if (parts.length !== 4) return null;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, parts[3] ?? 0];
}

function normalizeIpv4MappedAddress(address: string): string {
  const normalized = address.toLowerCase();
  if (!normalized.startsWith('::ffff:')) return address;

  const mappedAddress = normalized.slice('::ffff:'.length);
  if (net.isIP(mappedAddress) === 4) return mappedAddress;

  const parts = mappedAddress.split(':');
  if (parts.length !== 2) return address;
  if (!parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return address;

  const high = Number.parseInt(parts[0] ?? '', 16);
  const low = Number.parseInt(parts[1] ?? '', 16);
  if (!Number.isInteger(high) || !Number.isInteger(low) || high < 0 || high > 0xffff || low < 0 || low > 0xffff) {
    return address;
  }

  return [
    (high >> 8) & 0xff,
    high & 0xff,
    (low >> 8) & 0xff,
    low & 0xff,
  ].join('.');
}

function capResponseExcerpt(text: string): string {
  return text.length > RESPONSE_EXCERPT_LIMIT ? text.slice(0, RESPONSE_EXCERPT_LIMIT) : text;
}

function errorToMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Webhook delivery failed';
}

function toSubscriptionDto(row: WebhookSubscriptionRow): WebhookSubscriptionDto {
  return {
    id: row.id,
    target_url: row.target_url,
    event_types: row.event_types,
    active: row.active,
    signing_secret_fingerprint: row.signing_secret_fingerprint,
    signing_secret_version: row.signing_secret_version,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

function subscriptionCursor(row: WebhookSubscriptionCursorRow): StableDocumentCursor {
  return {
    id: row.id,
    timestamp: row.created_at_cursor,
  };
}

function toDeliveryDto(row: any): WebhookDeliveryDto {
  return {
    id: row.id,
    webhook_subscription_id: row.webhook_subscription_id,
    webhook_event_id: row.webhook_event_id,
    platform_event_id: row.platform_event_id,
    idempotency_key: row.idempotency_key,
    event_type: row.event_type,
    signing_secret_version: row.signing_secret_version,
    attempt_number: row.attempt_number,
    status: row.status,
    request_url: row.request_url,
    response_status: row.response_status ?? null,
    response_excerpt: row.response_excerpt ?? null,
    error_message: row.error_message ?? null,
    latency_ms: row.latency_ms ?? null,
    attempted_at: row.attempted_at.toISOString(),
    next_attempt_at: row.next_attempt_at ? row.next_attempt_at.toISOString() : null,
    completed_at: row.completed_at ? row.completed_at.toISOString() : null,
    attempts: normalizeDeliveryAttempts(row.attempts),
  };
}

function deliveryCursor(row: WebhookDeliveryCursorRow): StableDocumentCursor {
  return {
    id: row.id,
    timestamp: row.attempted_at_cursor,
  };
}

function normalizeDeliveryAttempts(value: unknown): WebhookDeliveryAttemptDto[] {
  const attempts = Array.isArray(value) ? value : [];
  return attempts.map((attempt) => {
    const row = attempt as {
      id: string;
      attempt_number: number;
      status: WebhookDeliveryStatus;
      request_url: string;
      response_status: number | null;
      response_excerpt: string | null;
      error_message: string | null;
      latency_ms: number | null;
      attempted_at: string | Date;
      completed_at: string | Date | null;
    };
    return {
      id: row.id,
      attempt_number: row.attempt_number,
      status: row.status,
      request_url: row.request_url,
      response_status: row.response_status ?? null,
      response_excerpt: row.response_excerpt ?? null,
      error_message: row.error_message ?? null,
      latency_ms: row.latency_ms ?? null,
      attempted_at: toIsoString(row.attempted_at),
      completed_at: row.completed_at ? toIsoString(row.completed_at) : null,
    };
  });
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
