import type { NextFunction, Request, Response } from 'express';
import { pool } from '../../db/client.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { ApiError } from '../api-errors/ApiError.js';
import { publicErrorMiddleware } from '../api-errors/publicErrorMiddleware.js';
import { mergePublicApiRequestContext } from './requestContext.js';

type PublicRateLimitBucket = {
  capacity: number;
  tokens: number;
  refillRatePerMs: number;
  lastRefillAt: number;
};

export type PublicRateLimitOptions = {
  windowMs?: number;
  tokenMax?: number;
  appMax?: number;
  anonymousMax?: number;
  now?: () => number;
};

type OAuthTokenIdentity = {
  tokenId: string;
  clientId: string;
  appId: string;
  userId: string;
  workspaceId: string;
  scopes: string[];
};

const DEFAULT_WINDOW_MS = 60 * 1000;
const FLEETGRAPH_AGENT_CLIENT_ID_PREFIX = 'ship_oac_fleetgraph_agent_';
const publicRateLimitBuckets = new Map<string, PublicRateLimitBucket>();

export function resetPublicRateLimitState(): void {
  publicRateLimitBuckets.clear();
}

export function publicRateLimitHandler(
  req: Request,
  res: Response,
  next: NextFunction,
  retryAfterSeconds?: number
): void {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
  }

  publicErrorMiddleware(
    new ApiError('rate_limited', 'Too many requests. Please slow down.'),
    req,
    res,
    next
  );
}

export function createPublicRateLimitMiddleware(options: PublicRateLimitOptions = {}) {
  const windowMs = options.windowMs ?? readPositiveIntegerEnv('PUBLIC_API_RATE_LIMIT_WINDOW_MS', DEFAULT_WINDOW_MS);
  const tokenMax = options.tokenMax ?? readPositiveIntegerEnv('PUBLIC_API_TOKEN_RATE_LIMIT_MAX', defaultPublicLimit());
  const appMax = options.appMax ?? readPositiveIntegerEnv('PUBLIC_API_APP_RATE_LIMIT_MAX', defaultPublicLimit());
  const anonymousMax = options.anonymousMax ?? readPositiveIntegerEnv('PUBLIC_API_ANONYMOUS_RATE_LIMIT_MAX', defaultPublicLimit());
  const now = options.now ?? Date.now;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const startedAt = now();
    cleanupFullBuckets(startedAt);
    setRateLimitHeaders(res, anonymousMax, anonymousMax, startedAt, startedAt, windowMs);

    try {
      const tokenHash = bearerTokenHash(req);
      const identity = tokenHash ? await findOAuthTokenIdentity(tokenHash) : null;
      if (tokenHash) {
        mergePublicApiRequestContext(req, { tokenHash });
      }
      if (identity) {
        mergePublicApiRequestContext(req, {
          tokenId: identity.tokenId,
          appId: identity.appId,
          clientId: identity.clientId,
          userId: identity.userId,
          workspaceId: identity.workspaceId,
          scopes: identity.scopes,
        });
      }

      const checks = identity
        ? [
            checkBucket(`token:${identity.tokenId}`, tokenMax, windowMs, startedAt),
            checkBucket(`app:${identity.clientId}`, appMax, windowMs, startedAt),
          ]
        : [checkBucket(`anonymous:${req.ip ?? 'unknown'}`, anonymousMax, windowMs, startedAt)];

      const exceeded = checks.find(check => check.exceeded);
      if (exceeded) {
        const retryAfterSeconds = secondsUntil(exceeded.nextTokenAt, startedAt);
        setRateLimitHeaders(res, exceeded.limit, 0, exceeded.nextTokenAt, startedAt, windowMs);
        publicRateLimitHandler(req, res, next, retryAfterSeconds);
        return;
      }

      for (const check of checks) {
        consumeBucket(check.key);
      }

      const mostConstrained = checks.reduce((current, check) => (
        check.remainingRatio < current.remainingRatio ? check : current
      ));
      setRateLimitHeaders(
        res,
        mostConstrained.limit,
        Math.max(0, mostConstrained.remaining - 1),
        mostConstrained.resetAfterConsumeAt,
        startedAt,
        windowMs
      );

      next();
    } catch (error) {
      next(new ApiError('server_error', 'Public API rate-limit check failed', { cause: error }));
    }
  };
}

function bearerTokenHash(req: Request): string | null {
  const authorization = req.headers.authorization;
  if (!authorization) {
    return null;
  }

  const parts = authorization.split(/\s+/);
  if (parts.length !== 2 || parts[0] !== 'Bearer' || !parts[1]) {
    return null;
  }

  return hashOAuthToken(parts[1]);
}

async function findOAuthTokenIdentity(tokenHash: string): Promise<OAuthTokenIdentity | null> {
  const result = await pool.query(
    `SELECT
       t.id AS token_id,
       t.client_id,
       t.user_id,
       t.workspace_id,
       t.scopes,
       a.id AS app_id
     FROM oauth_access_tokens t
     JOIN oauth_apps a ON (
       (t.oauth_app_id IS NOT NULL AND a.id = t.oauth_app_id AND a.client_id = t.client_id)
       OR (
         t.oauth_app_id IS NULL
         AND LEFT(t.client_id, LENGTH($2)) <> $2
         AND a.client_id = t.client_id
       )
     )
     JOIN workspace_memberships wm
       ON wm.workspace_id = t.workspace_id AND wm.user_id = t.user_id
     WHERE t.token_hash = $1
       AND t.revoked_at IS NULL
       AND t.expires_at > NOW()
       AND a.revoked_at IS NULL`,
    [tokenHash, FLEETGRAPH_AGENT_CLIENT_ID_PREFIX]
  );

  const row = result.rows[0];
  if (!row) {
    return null;
  }

  return {
    tokenId: row.token_id,
    clientId: row.client_id,
    appId: row.app_id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    scopes: row.scopes ?? [],
  };
}

type PublicRateLimitCheck = {
  key: string;
  exceeded: boolean;
  limit: number;
  remaining: number;
  remainingRatio: number;
  resetAfterConsumeAt: number;
  nextTokenAt: number;
};

function checkBucket(
  key: string,
  limit: number,
  windowMs: number,
  timestamp: number
): PublicRateLimitCheck {
  const existing = publicRateLimitBuckets.get(key);
  const bucket = refillBucket(
    existing ?? {
      capacity: limit,
      tokens: limit,
      refillRatePerMs: limit / windowMs,
      lastRefillAt: timestamp,
    },
    limit,
    windowMs,
    timestamp
  );
  publicRateLimitBuckets.set(key, bucket);
  const remaining = Math.floor(bucket.tokens);
  const nextTokenAt = bucket.tokens >= 1
    ? timestamp
    : timestamp + ((1 - bucket.tokens) / bucket.refillRatePerMs);
  const tokensAfterConsume = Math.max(0, bucket.tokens - 1);

  return {
    key,
    exceeded: bucket.tokens < 1,
    limit,
    remaining,
    remainingRatio: remaining / limit,
    resetAfterConsumeAt: tokensAfterConsume >= bucket.capacity
      ? timestamp
      : timestamp + ((bucket.capacity - tokensAfterConsume) / bucket.refillRatePerMs),
    nextTokenAt,
  };
}

function consumeBucket(key: string): void {
  const bucket = publicRateLimitBuckets.get(key);
  if (!bucket) {
    return;
  }

  bucket.tokens = Math.max(0, bucket.tokens - 1);
  publicRateLimitBuckets.set(key, bucket);
}

function refillBucket(
  bucket: PublicRateLimitBucket,
  limit: number,
  windowMs: number,
  timestamp: number
): PublicRateLimitBucket {
  const capacity = limit;
  const refillRatePerMs = limit / windowMs;
  const elapsedMs = Math.max(0, timestamp - bucket.lastRefillAt);
  const tokens = Math.min(capacity, bucket.tokens + (elapsedMs * refillRatePerMs));

  return {
    capacity,
    tokens,
    refillRatePerMs,
    lastRefillAt: timestamp,
  };
}

function cleanupFullBuckets(timestamp: number): void {
  for (const [key, bucket] of publicRateLimitBuckets) {
    const refilledTokens = bucket.tokens + (Math.max(0, timestamp - bucket.lastRefillAt) * bucket.refillRatePerMs);
    if (refilledTokens >= bucket.capacity) {
      publicRateLimitBuckets.delete(key);
    }
  }
}

function setRateLimitHeaders(
  res: Response,
  limit: number,
  remaining: number,
  resetAt: number,
  timestamp: number,
  windowMs: number
): void {
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(secondsUntil(resetAt, timestamp)));
  res.setHeader('RateLimit-Limit', String(limit));
  res.setHeader('RateLimit-Remaining', String(remaining));
  res.setHeader('RateLimit-Reset', String(secondsUntil(resetAt, timestamp)));
  res.setHeader('RateLimit-Policy', `${limit};w=${Math.ceil(windowMs / 1000)}`);
}

function secondsUntil(resetAt: number, timestamp: number): number {
  return Math.max(1, Math.ceil((resetAt - timestamp) / 1000));
}

function defaultPublicLimit(): number {
  return process.env.NODE_ENV === 'test' || process.env.E2E_TEST === '1'
    ? 10000
    : process.env.NODE_ENV === 'production'
      ? 100
      : 1000;
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
