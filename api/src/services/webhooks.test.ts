import dns from 'dns/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('dns/promises', () => ({
  default: {
    lookup: vi.fn(),
  },
}));

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
  },
}));

import { validateWebhookTarget } from './webhooks.js';

const originalNodeEnv = process.env.NODE_ENV;

describe('webhook target validation', () => {
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    vi.mocked(dns.lookup).mockReset();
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
