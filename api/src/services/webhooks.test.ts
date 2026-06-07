import crypto from 'crypto';
import dns from 'dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../db/client.js';
import { inProcessEventBus } from '../platform/events/InProcessEventBus.js';

vi.mock('dns/promises', () => ({
  default: {
    lookup: vi.fn(),
  },
}));

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
}));

import { validateWebhookTarget, WebhookService } from './webhooks.js';

const originalNodeEnv = process.env.NODE_ENV;

describe('webhook target validation', () => {
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    vi.mocked(dns.lookup).mockReset();
    vi.mocked(pool.query).mockReset();
    vi.mocked(pool.connect).mockReset();
  });

  it('blocks IPv4-mapped IPv6 DNS answers in production', async () => {
    process.env.NODE_ENV = 'production';
    vi.mocked(dns.lookup).mockResolvedValue([
      { address: '::ffff:169.254.169.254', family: 6 },
    ] as never);

    await expect(validateWebhookTarget('https://webhook.example.test/ship'))
      .rejects.toThrow(/blocked private or metadata address/);
  });

  it('blocks hex-form IPv4-mapped IPv6 loopback DNS answers in production', async () => {
    process.env.NODE_ENV = 'production';
    vi.mocked(dns.lookup).mockResolvedValue([
      { address: '::ffff:7f00:1', family: 6 },
    ] as never);

    await expect(validateWebhookTarget('https://webhook.example.test/ship'))
      .rejects.toThrow(/blocked private or metadata address/);
  });
});

describe('webhook retry processing', () => {
  afterEach(() => {
    vi.mocked(pool.query).mockReset();
    vi.mocked(pool.connect).mockReset();
  });

  it('selects due retries without mutating before delivery', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({ rows: [] } as never);

    const processed = await WebhookService.processDueRetries({
      now: new Date('2026-06-02T00:00:00.000Z'),
      limit: 10,
    });

    expect(processed).toBe(0);
    const query = vi.mocked(pool.query).mock.calls[0]![0] as string;
    expect(query).toContain('SELECT d.*, e.event_type, e.payload, e.platform_event_id');
    expect(query).toContain('JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id');
    expect(query).toContain('AND s.active = TRUE');
    expect(query).toContain('LIMIT $2\n       FOR UPDATE OF d SKIP LOCKED');
    expect(query).toContain("d.status = 'failed'");
    expect(query).not.toContain("SET status = 'pending'");
  });

  it('does not replay a delivery that is already pending', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{
        id: 'delivery-1',
        workspace_id: 'workspace-1',
        webhook_subscription_id: 'subscription-1',
        webhook_event_id: 'event-1',
        signing_secret_version: 1,
        signing_secret_ciphertext: 'ciphertext',
        signing_secret_key_id: 'key',
        attempt_number: 1,
        status: 'pending',
        request_url: 'https://example.test/webhook',
        response_status: null,
        response_excerpt: null,
        error_message: null,
        latency_ms: null,
        attempted_at: new Date('2026-06-02T00:00:00.000Z'),
        next_attempt_at: null,
        completed_at: null,
        created_at: new Date('2026-06-02T00:00:00.000Z'),
        event_type: 'document.created',
        payload: { id: 'event-id', type: 'document.created', data: {} },
        platform_event_id: 'event-id',
      }],
    } as never);

    await expect(WebhookService.replayDelivery('workspace-1', 'delivery-1'))
      .resolves.toBeNull();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('paginates public webhook deliveries by immutable created_at when attempted_at moves newer than the cursor', async () => {
    const movedNewerId = crypto.randomUUID();
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [deliveryRow({
        id: movedNewerId,
        created_at: new Date('2026-06-02T00:00:00.000Z'),
        created_at_cursor: '2026-06-02T00:00:00.000000Z',
        attempted_at: new Date('2099-01-01T00:00:00.000Z'),
      })],
    } as never);

    const page = await WebhookService.listDeliveriesPage({
      workspaceId: crypto.randomUUID(),
      limit: 10,
      cursor: {
        id: crypto.randomUUID(),
        timestamp: '2026-06-03T00:00:00.000Z',
      },
    });

    expect(page.deliveries.map((delivery) => delivery.id)).toEqual([movedNewerId]);
    const query = vi.mocked(pool.query).mock.calls[0]![0] as string;
    expect(query).toContain('(d.created_at, d.id) <');
    expect(query).toContain('ORDER BY d.created_at DESC, d.id DESC');
    expect(query).not.toContain('(d.attempted_at, d.id) <');
    expect(query).not.toContain('ORDER BY d.attempted_at DESC, d.id DESC');
  });

  it('builds the next public webhook delivery cursor from created_at when attempted_at moves older', async () => {
    const firstId = crypto.randomUUID();
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [
        deliveryRow({
          id: firstId,
          created_at: new Date('2026-06-03T00:00:00.000Z'),
          created_at_cursor: '2026-06-03T00:00:00.000000Z',
          attempted_at: new Date('2000-01-01T00:00:00.000Z'),
        }),
        deliveryRow({
          id: crypto.randomUUID(),
          created_at: new Date('2026-06-02T00:00:00.000Z'),
          created_at_cursor: '2026-06-02T00:00:00.000000Z',
          attempted_at: new Date('2026-06-02T00:00:00.000Z'),
        }),
      ],
    } as never);

    const page = await WebhookService.listDeliveriesPage({
      workspaceId: crypto.randomUUID(),
      limit: 1,
    });

    expect(page.deliveries.map((delivery) => delivery.id)).toEqual([firstId]);
    expect(page.nextCursorSource).toEqual({
      id: firstId,
      timestamp: '2026-06-03T00:00:00.000000Z',
    });
  });

  it('does not send an initial queued delivery after the delivery row is gone', async () => {
    const workspaceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const now = '2026-06-02T00:00:00.000Z';
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ acquired: true }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };

    vi.mocked(pool.query)
      .mockResolvedValueOnce({
        rows: [{
          id: subscriptionId,
          workspace_id: workspaceId,
          oauth_app_id: null,
          target_url: 'https://example.test/webhook',
          event_types: ['document.created'],
          signing_secret_ciphertext: 'deleted-before-send',
          signing_secret_key_id: 'key',
          signing_secret_version: 1,
          signing_secret_fingerprint: 'fingerprint',
          signing_secret_hash: 'hash',
          active: true,
          created_at: new Date(now),
          updated_at: new Date(now),
        }],
      } as never)
      .mockResolvedValueOnce({ rows: [{ id: crypto.randomUUID() }] } as never)
      .mockResolvedValueOnce({ rows: [{ id: deliveryId }] } as never);
    vi.mocked(pool.connect).mockResolvedValueOnce(client as never);

    WebhookService.initializeEventDelivery();
    await inProcessEventBus.publish({
      id: eventId,
      type: 'document.created',
      schema_version: 1,
      occurred_at: now,
      data: {
        document: {
          id: crypto.randomUUID(),
          workspace_id: workspaceId,
          document_type: 'prd',
          title: 'Deleted subscription race',
          visibility: 'workspace',
          created_by: crypto.randomUUID(),
          created_at: now,
          updated_at: now,
        },
      },
    });

    await waitFor(() => client.release.mock.calls.length === 1);

    expect(client.query).toHaveBeenCalledTimes(3);
    expect(client.query.mock.calls[1]?.[0]).toContain('JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id');
    expect(client.query.mock.calls[1]?.[0]).not.toContain('active = TRUE');
    expect(client.query.mock.calls.some(([query]) => String(query).includes('SET status ='))).toBe(false);
    expect(vi.mocked(dns.lookup)).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('attempts an initial queued delivery after the subscription is deactivated post-enqueue', async () => {
    const workspaceId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();
    const eventId = crypto.randomUUID();
    const deliveryId = crypto.randomUUID();
    const webhookEventId = crypto.randomUUID();
    const now = '2026-06-02T00:00:00.000Z';
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ acquired: true }] })
        .mockResolvedValueOnce({ rows: [{ status: 'pending', next_attempt_at: null, active: false }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ attempt_number: 1 }] })
        .mockResolvedValueOnce({
          rows: [{
            workspace_id: workspaceId,
            webhook_subscription_id: subscriptionId,
            webhook_event_id: webhookEventId,
            attempt_number: 1,
            request_url: 'https://example.test/webhook',
            attempted_at: new Date(now),
          }],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };

    vi.mocked(pool.query)
      .mockResolvedValueOnce({
        rows: [{
          id: subscriptionId,
          workspace_id: workspaceId,
          oauth_app_id: null,
          target_url: 'https://example.test/webhook',
          event_types: ['document.created'],
          signing_secret_ciphertext: 'deactivated-after-enqueue',
          signing_secret_key_id: 'key',
          signing_secret_version: 1,
          signing_secret_fingerprint: 'fingerprint',
          signing_secret_hash: 'hash',
          active: true,
          created_at: new Date(now),
          updated_at: new Date(now),
        }],
      } as never)
      .mockResolvedValueOnce({ rows: [{ id: webhookEventId }] } as never)
      .mockResolvedValueOnce({ rows: [{ id: deliveryId }] } as never);
    vi.mocked(pool.connect).mockResolvedValueOnce(client as never);

    WebhookService.initializeEventDelivery();
    await inProcessEventBus.publish({
      id: eventId,
      type: 'document.created',
      schema_version: 1,
      occurred_at: now,
      data: {
        document: {
          id: crypto.randomUUID(),
          workspace_id: workspaceId,
          document_type: 'prd',
          title: 'Deactivated subscription race',
          visibility: 'workspace',
          created_by: crypto.randomUUID(),
          created_at: now,
          updated_at: now,
        },
      },
    });

    await waitFor(() => client.release.mock.calls.length === 1);

    expect(client.query.mock.calls[1]?.[0]).toContain('JOIN webhook_subscriptions s ON s.id = d.webhook_subscription_id');
    expect(client.query.mock.calls[1]?.[0]).not.toContain('active = TRUE');
    expect(client.query.mock.calls.some(([query]) => (
      String(query).includes("SET status = $2")
    ))).toBe(true);
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});

function deliveryRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-06-02T00:00:00.000Z');
  return {
    id: crypto.randomUUID(),
    workspace_id: crypto.randomUUID(),
    webhook_subscription_id: crypto.randomUUID(),
    webhook_event_id: crypto.randomUUID(),
    signing_secret_version: 1,
    signing_secret_ciphertext: 'ciphertext',
    signing_secret_key_id: 'key',
    attempt_number: 1,
    status: 'success',
    request_url: 'https://example.test/webhook',
    response_status: 202,
    response_excerpt: 'accepted',
    error_message: null,
    latency_ms: 10,
    attempted_at: now,
    next_attempt_at: null,
    completed_at: now,
    created_at: now,
    created_at_cursor: '2026-06-02T00:00:00.000000Z',
    event_type: 'document.created',
    platform_event_id: crypto.randomUUID(),
    idempotency_key: crypto.randomUUID(),
    payload: { id: crypto.randomUUID(), type: 'document.created', data: {} },
    attempts: [],
    ...overrides,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for webhook service test condition');
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}
