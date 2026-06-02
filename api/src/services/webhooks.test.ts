import dns from 'dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../db/client.js';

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
});
