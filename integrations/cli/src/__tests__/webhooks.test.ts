import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../runCli.js';
import type { ShipTokenSet } from '@ship/sdk';

describe('ship webhooks', () => {
  const originalFetch = globalThis.fetch;
  const originalTokenStorePath = process.env.SHIP_TOKEN_STORE_PATH;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restoreEnv('SHIP_TOKEN_STORE_PATH', originalTokenStorePath);
    vi.restoreAllMocks();
  });

  it('tails public webhook delivery logs through the SDK-backed client', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [
        deliveryDto({ id: 'delivery-1', status: 'success' }),
      ],
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--timeout-ms',
        '100',
        '--poll-interval-ms',
        '1',
      ]);

      const url = fetchMock.mock.calls[0]?.[0] as URL;
      expect(url.toString()).toBe('https://ship.example.com/api/v1/webhooks/deliveries?limit=20');
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'GET',
        headers: {
          Authorization: 'Bearer pf_at_cli_webhooks',
        },
      });
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(
        deliveryDto({ id: 'delivery-1', status: 'success' }),
      );
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('fails --once when no webhook delivery arrives before timeout', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    globalThis.fetch = vi.fn(async () => jsonResponse({ data: [] })) as unknown as typeof fetch;

    try {
      await expect(runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--timeout-ms',
        '5',
        '--poll-interval-ms',
        '1',
      ])).rejects.toThrow('No webhook delivery received within 5ms.');
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('waits for a terminal status before completing --once', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const pending = deliveryDto({ id: 'delivery-1', status: 'pending' });
    const success = deliveryDto({ id: 'delivery-1', status: 'success' });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: [pending] }))
      .mockResolvedValueOnce(jsonResponse({ data: [success] })) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--timeout-ms',
        '100',
        '--poll-interval-ms',
        '1',
      ]);

      expect(consoleLog).toHaveBeenCalledOnce();
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(success);
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('prints delivery status transitions while tailing', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const pending = deliveryDto({ id: 'delivery-1', status: 'pending' });
    const success = deliveryDto({ id: 'delivery-1', status: 'success' });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: [pending] }))
      .mockResolvedValueOnce(jsonResponse({ data: [success] }))
      .mockImplementation(() => Promise.resolve(jsonResponse({ data: [success] }))) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--timeout-ms',
        '5',
        '--poll-interval-ms',
        '1',
      ]);

      expect(consoleLog).toHaveBeenCalledTimes(2);
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(pending);
      expect(JSON.parse(consoleLog.mock.calls[1]?.[0] as string)).toEqual(success);
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('can ignore existing deliveries while waiting for a new one', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const existing = deliveryDto({
      id: 'delivery-existing',
      status: 'success',
      attempted_at: new Date(Date.now() - 1000).toISOString(),
    });
    const fresh = deliveryDto({
      id: 'delivery-fresh',
      status: 'success',
      attempted_at: new Date(Date.now() + 1000).toISOString(),
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ data: [existing] }))
      .mockResolvedValueOnce(jsonResponse({ data: [fresh, existing] }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--ignore-existing',
        '--timeout-ms',
        '100',
        '--poll-interval-ms',
        '1',
      ]);

      expect(consoleLog).toHaveBeenCalledOnce();
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(fresh);
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('can tail only deliveries attempted after an explicit timestamp', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const existing = deliveryDto({
      id: 'delivery-existing',
      status: 'success',
      attempted_at: '2026-01-01T00:00:00.000Z',
    });
    const fresh = deliveryDto({
      id: 'delivery-fresh',
      status: 'success',
      attempted_at: '2026-01-01T00:00:01.000Z',
    });
    globalThis.fetch = vi.fn(async () => jsonResponse({ data: [fresh, existing] })) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--after-attempted-at',
        '2026-01-01T00:00:00.500Z',
        '--timeout-ms',
        '100',
        '--poll-interval-ms',
        '1',
      ]);

      expect(consoleLog).toHaveBeenCalledOnce();
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(fresh);
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });
});

async function writeToken(): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-cli-webhooks-'));
  const tokenPath = join(tempDir, 'tokens.json');
  const tokens: ShipTokenSet = {
    accessToken: 'pf_at_cli_webhooks',
    tokenType: 'Bearer',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    scope: ['documents:write', 'webhooks:manage'],
  };
  await writeFile(tokenPath, JSON.stringify(tokens), 'utf8');
  return tokenPath;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function deliveryDto(overrides: { id: string; status: 'pending' | 'success' | 'failed' | 'dlq'; attempted_at?: string }) {
  return {
    id: overrides.id,
    webhook_subscription_id: 'subscription-1',
    webhook_event_id: 'event-1',
    event_type: 'document.created',
    signing_secret_version: 1,
    attempt_number: 1,
    status: overrides.status,
    request_url: 'https://listener.example.com/ship',
    response_status: overrides.status === 'pending' ? null : 202,
    response_excerpt: overrides.status === 'pending' ? null : 'accepted',
    error_message: null,
    latency_ms: overrides.status === 'pending' ? null : 12,
    attempted_at: overrides.attempted_at ?? '2026-01-01T00:00:00.000Z',
    next_attempt_at: null,
    completed_at: overrides.status === 'pending' ? null : '2026-01-01T00:00:00.100Z',
    attempts: overrides.status === 'pending' ? [] : [
      {
        id: `${overrides.id}-attempt-1`,
        attempt_number: 1,
        status: overrides.status,
        request_url: 'https://listener.example.com/ship',
        response_status: 202,
        response_excerpt: 'accepted',
        error_message: null,
        latency_ms: 12,
        attempted_at: overrides.attempted_at ?? '2026-01-01T00:00:00.000Z',
        completed_at: '2026-01-01T00:00:00.100Z',
      },
    ],
  };
}

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}
