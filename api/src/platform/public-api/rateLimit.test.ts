import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPublicRateLimitMiddleware,
  resetPublicRateLimitState,
} from './rateLimit.js';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  hashOAuthToken: vi.fn((token: string) => `hash:${token}`),
}));

vi.mock('../../db/client.js', () => ({
  pool: {
    query: mocks.query,
  },
}));

vi.mock('../../services/oauth-flow.js', () => ({
  hashOAuthToken: mocks.hashOAuthToken,
}));

describe('public API token-bucket rate limiter', () => {
  afterEach(() => {
    resetPublicRateLimitState();
    mocks.query.mockReset();
    mocks.hashOAuthToken.mockClear();
  });

  it('allows a token burst up to capacity, limits the next request, and refills deterministically', async () => {
    let now = 1_700_000_000_000;
    mockTokenIdentities();
    const middleware = createPublicRateLimitMiddleware({
      tokenMax: 2,
      appMax: 100,
      windowMs: 1000,
      now: () => now,
    });

    expect((await invoke(middleware, tokenRequest('token-a'))).nextCalled).toBe(true);
    expect((await invoke(middleware, tokenRequest('token-a'))).nextCalled).toBe(true);
    const limited = await invoke(middleware, tokenRequest('token-a', 'req_token_limited'));

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['Retry-After']).toBe('1');
    expect(limited.headers['X-RateLimit-Limit']).toBe('2');
    expect(limited.headers['X-RateLimit-Remaining']).toBe('0');
    expect(limited.headers['X-RateLimit-Reset']).toBe('1');
    expect(limited.body).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Please slow down.',
      details: {},
      request_id: 'req_token_limited',
    });

    now += 500;
    const refilled = await invoke(middleware, tokenRequest('token-a'));

    expect(refilled.nextCalled).toBe(true);
    expect(refilled.headers['X-RateLimit-Remaining']).toBe('0');
  });

  it('enforces the app bucket across tokens and reports the stricter bucket', async () => {
    mockTokenIdentities();
    const middleware = createPublicRateLimitMiddleware({
      tokenMax: 100,
      appMax: 2,
      windowMs: 1000,
      now: () => 1_700_000_100_000,
    });

    expect((await invoke(middleware, tokenRequest('token-a'))).nextCalled).toBe(true);
    expect((await invoke(middleware, tokenRequest('token-b'))).nextCalled).toBe(true);
    const limited = await invoke(middleware, tokenRequest('token-a', 'req_app_limited'));

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['X-RateLimit-Limit']).toBe('2');
    expect(limited.headers['RateLimit-Limit']).toBe('2');
    expect(limited.headers['Retry-After']).toBe('1');
    expect(limited.body.request_id).toBe('req_app_limited');
  });

  it('eliminates fixed-window boundary bursts', async () => {
    let now = 1_700_000_200_999;
    mockTokenIdentities();
    const middleware = createPublicRateLimitMiddleware({
      tokenMax: 2,
      appMax: 100,
      windowMs: 1000,
      now: () => now,
    });

    expect((await invoke(middleware, tokenRequest('token-a'))).nextCalled).toBe(true);
    expect((await invoke(middleware, tokenRequest('token-a'))).nextCalled).toBe(true);
    now += 1;
    const limited = await invoke(middleware, tokenRequest('token-a'));

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['Retry-After']).toBe('1');
  });

  it('keeps anonymous buckets separate from invalid bearer tokens and refills them', async () => {
    let now = 1_700_000_300_000;
    mockTokenIdentities();
    const middleware = createPublicRateLimitMiddleware({
      anonymousMax: 1,
      windowMs: 1000,
      now: () => now,
    });

    expect((await invoke(middleware, anonymousRequest('req_anon_1'))).nextCalled).toBe(true);
    expect((await invoke(middleware, tokenRequest('expired-token', 'req_invalid_1'))).nextCalled).toBe(true);
    const limited = await invoke(middleware, anonymousRequest('req_anon_2', '203.0.113.10'));

    expect(limited.statusCode).toBe(429);
    expect(limited.headers['Retry-After']).toBe('1');

    now += 1000;
    const refilled = await invoke(middleware, anonymousRequest('req_anon_3', '203.0.113.10'));

    expect(refilled.nextCalled).toBe(true);
  });
});

function mockTokenIdentities(): void {
  mocks.query.mockImplementation(async (_sql: string, values: string[]) => {
    const tokenHash = values[0];
    if (tokenHash === 'hash:token-a') {
      return { rows: [identityRow('token-a-id')] };
    }
    if (tokenHash === 'hash:token-b') {
      return { rows: [identityRow('token-b-id')] };
    }
    return { rows: [] };
  });
}

function identityRow(tokenId: string) {
  return {
    token_id: tokenId,
    client_id: 'client-1',
    app_id: 'app-1',
    user_id: 'user-1',
    workspace_id: 'workspace-1',
    scopes: ['documents:read'],
  };
}

function tokenRequest(token: string, requestId = 'req_token'): Request {
  return request({
    authorization: `Bearer ${token}`,
    'x-request-id': requestId,
  });
}

function anonymousRequest(requestId: string, ip = '203.0.113.10'): Request {
  return request({ 'x-request-id': requestId }, ip);
}

function request(headers: Record<string, string>, ip = '203.0.113.20'): Request {
  return {
    headers,
    ip,
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as Request;
}

async function invoke(
  middleware: ReturnType<typeof createPublicRateLimitMiddleware>,
  req: Request
): Promise<{
  body: any;
  headers: Record<string, string>;
  nextCalled: boolean;
  nextError: unknown;
  statusCode: number | undefined;
}> {
  const headers: Record<string, string> = {};
  let body: any;
  let statusCode: number | undefined;
  let nextCalled = false;
  let nextError: unknown;
  const res = {
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(value: unknown) {
      body = value;
      return this;
    },
  } as Response;
  const next: NextFunction = (error?: unknown) => {
    nextCalled = !error;
    nextError = error;
  };

  await middleware(req, res, next);

  return {
    body,
    headers,
    nextCalled,
    nextError,
    statusCode,
  };
}
