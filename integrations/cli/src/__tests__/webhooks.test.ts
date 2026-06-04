import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../runCli.js';
import type { ShipTokenSet } from '@ship/sdk';

type CapturedWebhookRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  rawBody: string;
};

const httpMock = vi.hoisted(() => {
  const state: {
    handler?: (req: unknown, res: unknown) => void;
    createServer: ReturnType<typeof vi.fn>;
  } = {
    createServer: vi.fn((handler: (req: unknown, res: unknown) => void) => {
      state.handler = handler;
      return {
        listening: false,
        once: vi.fn(),
        off: vi.fn(),
        listen: vi.fn(function listen(
          this: { listening: boolean },
          _port: number,
          _host: string,
          callback: () => void,
        ) {
          this.listening = true;
          callback();
          return this;
        }),
        address: vi.fn(() => ({ port: 4567 })),
        close: vi.fn(function close(
          this: { listening: boolean },
          callback: (error?: Error) => void,
        ) {
          this.listening = false;
          callback();
        }),
      };
    }),
  };
  return state;
});

vi.mock('node:http', () => ({
  default: {
    createServer: httpMock.createServer,
  },
}));

describe('ship webhooks', () => {
  const originalFetch = globalThis.fetch;
  const originalTokenStorePath = process.env.SHIP_TOKEN_STORE_PATH;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restoreEnv('SHIP_TOKEN_STORE_PATH', originalTokenStorePath);
    vi.restoreAllMocks();
  });

  it('listens for signed webhook payloads and verifies them with the SDK helper', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const requestUrl = new URL(String(url));
      if (
        requestUrl.pathname === '/api/v1/webhooks/subscription-verified' &&
        init?.method === 'DELETE'
      ) {
        return emptyResponse();
      }

      const body = JSON.parse(String(init?.body));
      expect(body.target_url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/ship-webhook-tail$/);
      expect(body.event_types).toEqual(['document.created']);
      return jsonResponse(
        webhookSubscription({
          id: 'subscription-verified',
          target_url: body.target_url,
          signing_secret: 'whsec_verified',
        }),
        { status: 201 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const tail = runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--timeout-ms',
        '1000',
      ]);
      const targetUrl = await waitForCreatedTargetUrl(fetchMock);
      const rawBody = JSON.stringify({
        id: 'evt_document_1',
        type: 'document.created',
        data: { document: { id: 'doc-1', title: 'hello' } },
      });
      const response = await postWebhook(targetUrl, rawBody, 'whsec_verified', {
        'Ship-Event': 'document.created',
        'Ship-Webhook-Id': 'subscription-verified',
        'Ship-Idempotency-Key': 'evt_document_1',
      });

      expect(response.status).toBe(202);
      await tail;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]?.[0] as URL).toString()).toBe(
        'https://ship.example.com/api/v1/webhooks/subscription-verified',
      );
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: 'DELETE' });
      const printed = JSON.parse(consoleLog.mock.calls[0]?.[0] as string);
      expect(printed).toMatchObject({
        type: 'webhook.received',
        verification: {
          ok: true,
          sdk_helper: 'verifyWebhook',
        },
        event_type: 'document.created',
        webhook_subscription_id: 'subscription-verified',
        idempotency_key: 'evt_document_1',
        payload: {
          id: 'evt_document_1',
          type: 'document.created',
        },
      });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('prints failed verification for signed webhook payloads with bad signatures', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    globalThis.fetch = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const requestUrl = new URL(String(url));
      if (
        requestUrl.pathname === '/api/v1/webhooks/subscription-failed' &&
        init?.method === 'DELETE'
      ) {
        return emptyResponse();
      }

      const body = JSON.parse(String(init?.body));
      return jsonResponse(
        webhookSubscription({
          id: 'subscription-failed',
          target_url: body.target_url,
          signing_secret: 'whsec_expected',
        }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const tail = runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--timeout-ms',
        '1000',
      ]);
      const targetUrl = await waitForCreatedTargetUrl(
        globalThis.fetch as unknown as ReturnType<typeof vi.fn>,
      );
      const response = await postWebhook(
        targetUrl,
        JSON.stringify({ id: 'evt_bad', type: 'document.created' }),
        'whsec_wrong',
        { 'Ship-Idempotency-Key': 'evt_bad' },
      );

      expect(response.status).toBe(400);
      await tail;
      const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
        method: 'DELETE',
      });
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toMatchObject({
        verification: { ok: false },
        idempotency_key: 'evt_bad',
      });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('can register a public target URL while listening on a local port', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const requestUrl = new URL(String(url));
      if (
        requestUrl.pathname === '/api/v1/webhooks/subscription-target-url' &&
        init?.method === 'DELETE'
      ) {
        return emptyResponse();
      }

      const body = JSON.parse(String(init?.body));
      expect(body.target_url).toBe('https://callback.example.com/ship-webhook-tail');
      return jsonResponse(
        webhookSubscription({
          id: 'subscription-target-url',
          target_url: body.target_url,
          signing_secret: 'whsec_target_url',
        }),
        { status: 201 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const tail = runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--target-url',
        'https://callback.example.com/ship-webhook-tail',
        '--once',
        '--timeout-ms',
        '1000',
      ]);
      const targetUrl = await waitForCreatedTargetUrl(fetchMock);
      expect(targetUrl).toBe('https://callback.example.com/ship-webhook-tail');

      const response = await postWebhook(
        'http://127.0.0.1:4567/ship-webhook-tail',
        JSON.stringify({ id: 'evt_public_target', type: 'document.created' }),
        'whsec_target_url',
        {
          'Ship-Idempotency-Key': 'evt_public_target',
        },
      );

      expect(response.status).toBe(202);
      await tail;
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toMatchObject({
        verification: { ok: true },
        idempotency_key: 'evt_public_target',
      });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('writes a ready file after the listener and temporary subscription are ready', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const readyFile = join(tokenPath, '..', 'webhook-ready.json');
    await writeFile(readyFile, '', 'utf8');
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const requestUrl = new URL(String(url));
      if (
        requestUrl.pathname === '/api/v1/webhooks/subscription-ready-file' &&
        init?.method === 'DELETE'
      ) {
        return emptyResponse();
      }

      const body = JSON.parse(String(init?.body));
      return jsonResponse(
        webhookSubscription({
          id: 'subscription-ready-file',
          target_url: body.target_url,
          signing_secret: 'whsec_ready_file',
        }),
        { status: 201 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      const tail = runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--ready-file',
        readyFile,
        '--once',
        '--timeout-ms',
        '1000',
      ]);
      const ready = await waitForReadyFile(readyFile);
      expect(ready).toEqual({
        local_url: 'http://127.0.0.1:4567/ship-webhook-tail',
        target_url: 'http://127.0.0.1:4567/ship-webhook-tail',
        event_type: 'document.created',
        webhook_subscription_id: 'subscription-ready-file',
      });

      const response = await postWebhook(
        ready.local_url,
        JSON.stringify({ id: 'evt_ready_file', type: 'document.created' }),
        'whsec_ready_file',
      );

      expect(response.status).toBe(202);
      await tail;
      expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'DELETE' });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('rejects non-http webhook target URLs', async () => {
    await expect(
      runCli(['webhooks', 'tail', '--target-url', 'file:///tmp/ship-webhook']),
    ).rejects.toThrow('--target-url must be an http or https URL');
  });

  it('deletes temporary webhook subscriptions when the listener times out', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async (url: URL | string, init?: RequestInit) => {
      const requestUrl = new URL(String(url));
      if (
        requestUrl.pathname === '/api/v1/webhooks/subscription-timeout' &&
        init?.method === 'DELETE'
      ) {
        return emptyResponse();
      }

      return jsonResponse(
        webhookSubscription({
          id: 'subscription-timeout',
          target_url: JSON.parse(String(init?.body)).target_url,
          signing_secret: 'whsec_timeout',
        }),
        { status: 201 },
      );
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      await expect(
        runCli([
          'webhooks',
          'tail',
          '--base-url',
          'https://ship.example.com',
          '--once',
          '--timeout-ms',
          '5',
        ]),
      ).rejects.toThrow('No signed webhook payload received within 5ms.');

      expect(fetchMock.mock.calls.at(-1)?.[0].toString()).toBe(
        'https://ship.example.com/api/v1/webhooks/subscription-timeout',
      );
      expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
        method: 'DELETE',
      });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('rejects delivery-log-only flags unless delivery-log mode is selected', async () => {
    await expect(
      runCli([
        'webhooks',
        'tail',
        '--base-url',
        'https://ship.example.com',
        '--once',
        '--after-attempted-at',
        '2026-01-01T00:00:00.000Z',
      ]),
    ).rejects.toThrow('--after-attempted-at only works with ship webhooks tail --delivery-log.');
  });

  it('tails public webhook delivery logs through the SDK-backed client', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        data: [deliveryDto({ id: 'delivery-1', status: 'success' })],
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--delivery-log',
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
      await expect(
        runCli([
          'webhooks',
          'tail',
          '--delivery-log',
          '--base-url',
          'https://ship.example.com',
          '--once',
          '--timeout-ms',
          '5',
          '--poll-interval-ms',
          '1',
        ]),
      ).rejects.toThrow('No webhook delivery received within 5ms.');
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
        '--delivery-log',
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
      .mockImplementation(() =>
        Promise.resolve(jsonResponse({ data: [success] })),
      ) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--delivery-log',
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
        '--delivery-log',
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
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ data: [fresh, existing] }),
    ) as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'webhooks',
        'tail',
        '--delivery-log',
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

async function waitForCreatedTargetUrl(fetchMock: ReturnType<typeof vi.fn>): Promise<string> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 500) {
    const createCall = fetchMock.mock.calls.find((call) =>
      String(call[0]).endsWith('/api/v1/webhooks'),
    );
    if (createCall) {
      return JSON.parse(String(createCall[1]?.body)).target_url;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('Timed out waiting for webhook subscription creation');
}

async function waitForReadyFile(path: string): Promise<{
  local_url: string;
  target_url: string;
  event_type: string;
  webhook_subscription_id?: string;
}> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 500) {
    try {
      return JSON.parse(await readFile(path, 'utf8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  }
  throw new Error('Timed out waiting for webhook ready file');
}

function postWebhook(
  targetUrl: string,
  rawBody: string,
  signingSecret: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const handler = httpMock.handler;
  if (!handler) throw new Error('Webhook listener was not started');
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = crypto
    .createHmac('sha256', signingSecret)
    .update(`${timestamp}.`)
    .update(rawBody)
    .digest('hex');
  const url = new URL(targetUrl);
  const request = new EventEmitter() as EventEmitter & CapturedWebhookRequest;
  request.method = 'POST';
  request.url = url.pathname;
  request.headers = {
    'content-type': 'application/json',
    'ship-signature': `t=${timestamp},v1=${signature}`,
    ...Object.fromEntries(
      Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
    ),
  };

  return new Promise((resolve, reject) => {
    const response = {
      statusCode: 200,
      body: '',
      end(chunk?: string) {
        this.body += chunk ?? '';
        resolve({ status: this.statusCode, body: this.body });
      },
    };
    handler(request, response);
    request.emit('data', Buffer.from(rawBody));
    request.emit('end');
  });
}

function webhookSubscription(overrides: {
  id: string;
  target_url: string;
  signing_secret: string;
}) {
  return {
    id: overrides.id,
    target_url: overrides.target_url,
    event_types: ['document.created'],
    active: true,
    signing_secret: overrides.signing_secret,
    signing_secret_fingerprint: 'fp_123',
    signing_secret_version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function deliveryDto(overrides: {
  id: string;
  status: 'pending' | 'success' | 'failed' | 'dlq';
  attempted_at?: string;
}) {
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
    attempts:
      overrides.status === 'pending'
        ? []
        : [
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

function emptyResponse(): Response {
  return new Response(null, { status: 204 });
}
