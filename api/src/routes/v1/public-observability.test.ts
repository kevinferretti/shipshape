import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import type { Response as SuperTestResponse } from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { resetPublicRateLimitState } from '../../platform/public-api/rateLimit.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';

describe('public v1 observability and abuse controls', () => {
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_obs_${testRunId}`;
  const clientSecret = `ship_oas_obs_${testRunId}`;
  const tokenA = `pf_at_obs_a_${testRunId}`;
  const tokenB = `pf_at_obs_b_${testRunId}`;
  const revokedToken = `pf_at_obs_revoked_${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let appId: string;

  beforeAll(async () => {
    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Public Observability ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const user = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Public Observability User')
       RETURNING id`,
      [`public-observability-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
    );
    userId = user.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [workspaceId, userId]
    );

    const app = await pool.query(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Public Observability App', $3, $4, $5, $6)
       RETURNING id`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['documents:read'],
      ]
    );
    appId = app.rows[0].id;

    await issueToken(tokenA, ['documents:read']);
    await issueToken(tokenB, ['documents:read']);
    await issueToken(revokedToken, ['documents:read'], { revoked: true });
  });

  beforeEach(async () => {
    resetPublicRateLimitState();
    await pool.query<never>('TRUNCATE TABLE public_api_audit_logs');
    clearPublicRateLimitEnv();
  });

  afterEach(() => {
    resetPublicRateLimitState();
    clearPublicRateLimitEnv();
    vi.restoreAllMocks();
  });

  function clearPublicRateLimitEnv(): void {
    delete process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX;
    delete process.env.PUBLIC_API_APP_RATE_LIMIT_MAX;
    delete process.env.PUBLIC_API_ANONYMOUS_RATE_LIMIT_MAX;
    delete process.env.PUBLIC_API_RATE_LIMIT_WINDOW_MS;
  }

  it('emits rate-limit headers on public metadata responses', async () => {
    const app = createApp();

    const response = await request(app)
      .get('/api/v1/openapi.json')
      .set('x-request-id', 'req_public_headers');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toBe('req_public_headers');
    expect(response.headers['x-ratelimit-limit']).toEqual(expect.any(String));
    expect(response.headers['x-ratelimit-remaining']).toEqual(expect.any(String));
    expect(response.headers['x-ratelimit-reset']).toEqual(expect.any(String));
    expect(response.headers['ratelimit-limit']).toEqual(expect.any(String));
    expect(response.headers['ratelimit-remaining']).toEqual(expect.any(String));
    expect(response.headers['ratelimit-reset']).toEqual(expect.any(String));
    expect(response.headers['ratelimit-policy']).toEqual(expect.any(String));
    expect(rawHeaderNames(response)).toEqual(expect.arrayContaining([
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
      'RateLimit-Policy',
    ]));
  });

  it('returns deterministic ApiError 429 responses for per-token limits', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '2';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '100';
    const app = createApp();

    await getMe(app, tokenA, 'req_token_limit_1').expect(200);
    await getMe(app, tokenA, 'req_token_limit_2').expect(200);
    const limited = await getMe(app, tokenA, 'req_token_limit_3');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('30');
    expect(limited.body).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Please slow down.',
      details: {},
      request_id: 'req_token_limit_3',
    });
    expect(limited.headers['x-ratelimit-limit']).toBe('2');
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');
    expect(limited.headers['x-ratelimit-reset']).toBe('30');
    expect(limited.headers['ratelimit-remaining']).toBe('0');
    expect(rawHeaderNames(limited)).toEqual(expect.arrayContaining([
      'X-RateLimit-Limit',
      'X-RateLimit-Remaining',
      'X-RateLimit-Reset',
      'Retry-After',
    ]));
  });

  it('returns deterministic ApiError 429 responses for per-app limits across tokens', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '100';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '2';
    const app = createApp();

    await getMe(app, tokenA, 'req_app_limit_1').expect(200);
    await getMe(app, tokenB, 'req_app_limit_2').expect(200);
    const limited = await getMe(app, tokenA, 'req_app_limit_3');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('30');
    expect(limited.body.code).toBe('rate_limited');
    expect(limited.body.request_id).toBe('req_app_limit_3');
  });

  it('uses token-bucket refill semantics for token limits with deterministic clock progression', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '2';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '100';
    process.env.PUBLIC_API_RATE_LIMIT_WINDOW_MS = '1000';
    let currentTime = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    const app = createApp();

    await getMe(app, tokenA, 'req_token_bucket_refill_1').expect(200);
    await getMe(app, tokenA, 'req_token_bucket_refill_2').expect(200);
    const limited = await getMe(app, tokenA, 'req_token_bucket_refill_3');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    expect(limited.headers['x-ratelimit-reset']).toBe('1');

    currentTime += 500;
    const refilled = await getMe(app, tokenA, 'req_token_bucket_refill_4');

    expect(refilled.status).toBe(200);
    expect(refilled.headers['x-ratelimit-limit']).toBe('2');
    expect(refilled.headers['x-ratelimit-remaining']).toBe('0');
  });

  it('eliminates fixed-window boundary bursts', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '2';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '100';
    process.env.PUBLIC_API_RATE_LIMIT_WINDOW_MS = '1000';
    let currentTime = 1_700_000_100_999;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    const app = createApp();

    await getMe(app, tokenA, 'req_boundary_burst_1').expect(200);
    await getMe(app, tokenA, 'req_boundary_burst_2').expect(200);
    currentTime += 1;
    const limited = await getMe(app, tokenA, 'req_boundary_burst_3');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    expect(limited.body.code).toBe('rate_limited');
  });

  it('applies anonymous public metadata buckets independently and refills them', async () => {
    process.env.PUBLIC_API_ANONYMOUS_RATE_LIMIT_MAX = '1';
    process.env.PUBLIC_API_RATE_LIMIT_WINDOW_MS = '1000';
    let currentTime = 1_700_000_200_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    const app = createApp();

    await request(app)
      .get('/api/v1/openapi.json')
      .set('x-request-id', 'req_anonymous_bucket_1')
      .expect(200);
    const limited = await request(app)
      .get('/api/v1/openapi.json')
      .set('x-request-id', 'req_anonymous_bucket_2');

    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    expect(limited.body).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Please slow down.',
      details: {},
      request_id: 'req_anonymous_bucket_2',
    });

    currentTime += 1000;
    await request(app)
      .get('/api/v1/openapi.json')
      .set('x-request-id', 'req_anonymous_bucket_3')
      .expect(200);
  });

  it('does not charge invalid stored tokens against the app-level quota', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '100';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '2';
    process.env.PUBLIC_API_ANONYMOUS_RATE_LIMIT_MAX = '100';
    const app = createApp();

    await getMe(app, tokenA, 'req_invalid_app_quota_1').expect(200);
    await getMe(app, revokedToken, 'req_invalid_app_quota_2').expect(401);
    await getMe(app, tokenB, 'req_invalid_app_quota_3').expect(200);
  });

  it('persists public audit rows for success, failure, and rate-limit paths', async () => {
    process.env.PUBLIC_API_TOKEN_RATE_LIMIT_MAX = '2';
    process.env.PUBLIC_API_APP_RATE_LIMIT_MAX = '100';
    const app = createApp();

    await getMe(app, tokenA, 'req_audit_success').expect(200);
    await request(app)
      .get('/api/v1/documents/not-a-uuid')
      .set('Authorization', `Bearer ${tokenA}`)
      .set('x-request-id', 'req_audit_failure')
      .expect(400);
    await getMe(app, tokenA, 'req_audit_limit_1').expect(429);

    const rows = await waitForAuditRows([
      'req_audit_success',
      'req_audit_failure',
      'req_audit_limit_1',
    ]);

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({
        request_id: 'req_audit_success',
        client_id: clientId,
        oauth_app_id: appId,
        user_id: userId,
        workspace_id: workspaceId,
        method: 'GET',
        route: 'GET /api/v1/me',
        required_scope: null,
        status_code: 200,
      }),
      expect.objectContaining({
        request_id: 'req_audit_failure',
        client_id: clientId,
        user_id: userId,
        route: 'GET /api/v1/documents/:id',
        required_scope: 'documents:read',
        status_code: 400,
      }),
      expect.objectContaining({
        request_id: 'req_audit_limit_1',
        client_id: clientId,
        user_id: userId,
        route: 'GET /api/v1/me',
        status_code: 429,
      }),
    ]));

    for (const row of rows) {
      expect(Number(row.latency_ms)).toBeGreaterThanOrEqual(0);
    }
  });

  async function issueToken(
    token: string,
    scopes: string[],
    options: { revoked?: boolean } = {}
  ): Promise<void> {
    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (
         token_hash, client_id, user_id, workspace_id, scopes, expires_at, revoked_at
       )
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour', $6)`,
      [
        hashOAuthToken(token),
        clientId,
        userId,
        workspaceId,
        scopes,
        options.revoked ? new Date() : null,
      ]
    );
  }
});

function getMe(app: ReturnType<typeof createApp>, token: string, requestId: string) {
  return request(app)
    .get('/api/v1/me')
    .set('Authorization', `Bearer ${token}`)
    .set('x-request-id', requestId);
}

async function waitForAuditRows(requestIds: string[]): Promise<any[]> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await pool.query(
      `SELECT *
       FROM public_api_audit_logs
       WHERE request_id = ANY($1)
       ORDER BY request_id`,
      [requestIds]
    );

    if (result.rows.length === requestIds.length) {
      return result.rows;
    }

    await new Promise(resolve => setTimeout(resolve, 25));
  }

  const result = await pool.query(
    `SELECT *
     FROM public_api_audit_logs
     WHERE request_id = ANY($1)
     ORDER BY request_id`,
    [requestIds]
  );
  return result.rows;
}

function rawHeaderNames(response: SuperTestResponse): string[] {
  const rawHeaders = (
    response as SuperTestResponse & { res?: { rawHeaders?: string[] } }
  ).res?.rawHeaders ?? [];
  return rawHeaders.filter((_, index) => index % 2 === 0);
}
