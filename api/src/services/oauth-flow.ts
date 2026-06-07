import crypto from 'crypto';
import type { Request } from 'express';
import { pool } from '../db/client.js';
import { SESSION_TIMEOUT_MS, ABSOLUTE_SESSION_TIMEOUT_MS } from '@ship/shared';
import { verifyOAuthClientSecretSync } from './oauth-apps.js';
import { scopeRegistry } from '../platform/scopes/ScopeRegistry.js';

export const AUTHORIZATION_REQUEST_TTL_MS = 10 * 60 * 1000;
export const AUTHORIZATION_CODE_TTL_MS = 10 * 60 * 1000;
export const DEVICE_CODE_TTL_MS = 15 * 60 * 1000;
export const DEVICE_CODE_DEFAULT_INTERVAL_SECONDS = 5;
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type OAuthApp = {
  id: string;
  workspace_id: string;
  name: string;
  client_id: string;
  client_secret_hash: string | null;
  client_type: OAuthClientType;
  redirect_uris: string[];
  requested_scopes: string[];
  revoked_at: Date | null;
};

export type OAuthClientType = 'confidential' | 'public';

export type SessionAuth = {
  sessionId: string;
  userId: string;
  workspaceId: string;
};

export function sha256Base64Url(value: string): string {
  return crypto.createHash('sha256').update(value).digest('base64url');
}

export function hashOAuthToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export function generateAuthorizationCode(): string {
  return `pf_code_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateDeviceCode(): string {
  return `pf_dc_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateUserCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const characters = Array.from({ length: 8 }, () => {
    const index = crypto.randomInt(0, alphabet.length);
    return alphabet[index];
  });

  return `${characters.slice(0, 4).join('')}-${characters.slice(4).join('')}`;
}

export function generateAccessToken(): string {
  return `pf_at_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateRefreshToken(): string {
  return `pf_rt_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

export async function findOAuthApp(clientId: string): Promise<OAuthApp | null> {
  const result = await pool.query<OAuthApp>(
    `SELECT id, workspace_id, name, client_id, client_secret_hash, client_type,
            redirect_uris, requested_scopes, revoked_at
     FROM oauth_apps
     WHERE client_id = $1`,
    [clientId],
  );

  return result.rows[0] ?? null;
}

export function validateClientSecret(
  app: OAuthApp,
  clientSecret: string | undefined,
): boolean {
  if (!clientSecret) {
    return false;
  }

  if (!app.client_secret_hash) {
    return false;
  }

  const verification = verifyOAuthClientSecretSync(clientSecret, app.client_secret_hash);
  return verification.valid;
}

export function parseScopes(scope: unknown): string[] {
  if (typeof scope !== 'string' || scope.trim().length === 0) {
    return [];
  }

  return [...new Set(scope.trim().split(/\s+/).filter(Boolean))];
}

export function assertRequestedScopesAllowed(
  app: OAuthApp,
  scopes: string[],
): boolean {
  if (scopeRegistry.unregistered(scopes).length > 0) {
    return false;
  }

  const allowedScopes = new Set(app.requested_scopes ?? []);
  return scopes.every((scope) => allowedScopes.has(scope));
}

export async function getValidSession(
  req: Request,
): Promise<SessionAuth | null> {
  const sessionId = req.cookies?.session_id;
  if (!sessionId) {
    return null;
  }

  const result = await pool.query(
    `SELECT id, user_id, workspace_id, expires_at, last_activity, created_at
     FROM sessions
     WHERE id = $1`,
    [sessionId],
  );
  const session = result.rows[0];
  if (!session) {
    return null;
  }

  const now = new Date();
  const lastActivity = new Date(session.last_activity);
  const createdAt = new Date(session.created_at);
  const inactivityMs = now.getTime() - lastActivity.getTime();
  const sessionAgeMs = now.getTime() - createdAt.getTime();

  if (
    sessionAgeMs > ABSOLUTE_SESSION_TIMEOUT_MS ||
    inactivityMs > SESSION_TIMEOUT_MS
  ) {
    await pool.query<never>('DELETE FROM sessions WHERE id = $1', [sessionId]);
    return null;
  }

  return {
    sessionId: session.id,
    userId: session.user_id,
    workspaceId: session.workspace_id,
  };
}

export async function userHasWorkspaceMembership(
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const result = await pool.query(
    `SELECT id
     FROM workspace_memberships
     WHERE user_id = $1 AND workspace_id = $2`,
    [userId, workspaceId],
  );

  return Boolean(result.rows[0]);
}

export async function cleanupExpiredOAuthFlowArtifacts(
  queryable: Pick<typeof pool, 'query'> = pool,
): Promise<void> {
  await queryable.query<never>(
    `DELETE FROM oauth_authorization_requests
     WHERE expires_at <= NOW()
        OR consumed_at <= NOW() - INTERVAL '1 day'`,
  );

  await queryable.query<never>(
    `DELETE FROM oauth_authorization_codes
     WHERE expires_at <= NOW()
        OR consumed_at <= NOW() - INTERVAL '1 day'`,
  );

  await queryable.query<never>(
    `DELETE FROM oauth_refresh_tokens
     WHERE expires_at <= NOW()
        OR revoked_at <= NOW() - INTERVAL '30 days'`,
  );

  await queryable.query<never>(
    `DELETE FROM oauth_device_codes
     WHERE expires_at <= NOW()
        OR consumed_at <= NOW() - INTERVAL '1 day'
        OR denied_at <= NOW() - INTERVAL '1 day'`,
  );
}
