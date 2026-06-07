import { pool } from '../db/client.js';
import { hashOAuthClientSecret } from './oauth-apps.js';
import { generateAccessToken, hashOAuthToken } from './oauth-flow.js';

export const FLEETGRAPH_AGENT_PUBLIC_API_SCOPES = [
  'documents:read',
  'issues:read',
  'issues:write',
  'sprints:read',
] as const;

export class FleetGraphPublicApiConfigError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'FleetGraphPublicApiConfigError';
    this.code = code;
  }
}

export async function createFleetGraphPublicApiToken(params: {
  workspaceId: string;
  userId: string;
  scopes: string[];
}): Promise<string> {
  const clientId = fleetGraphAgentClientId(params.workspaceId);
  const appId = await ensureFleetGraphAgentOAuthApp({
    workspaceId: params.workspaceId,
    ownerUserId: params.userId,
    clientId,
  });

  const token = generateAccessToken();
  await pool.query<never>(
    `INSERT INTO oauth_access_tokens (token_hash, oauth_app_id, client_id, user_id, workspace_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '5 minutes')`,
    [hashOAuthToken(token), appId, clientId, params.userId, params.workspaceId, params.scopes]
  );

  return token;
}

export async function ensureFleetGraphPublicApiRuntimeConfig(): Promise<void> {
  getFleetGraphPublicApiBaseUrl();
}

export function getFleetGraphPublicApiBaseUrl(): string {
  const configuredUrl = process.env.FLEETGRAPH_PUBLIC_API_BASE_URL
    || process.env.SHIP_PUBLIC_API_BASE_URL
    || process.env.SHIP_URL
    || process.env.APP_BASE_URL;

  if (configuredUrl) {
    return configuredUrl;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new FleetGraphPublicApiConfigError(
      'PUBLIC_API_BASE_URL_REQUIRED',
      'FleetGraph public API path requires FLEETGRAPH_PUBLIC_API_BASE_URL, SHIP_PUBLIC_API_BASE_URL, SHIP_URL, or APP_BASE_URL in production.'
    );
  }

  return `http://localhost:${process.env.PORT || 3000}`;
}

export function fleetGraphAgentClientId(workspaceId: string): string {
  return `ship_oac_fleetgraph_agent_${workspaceId.replace(/-/g, '')}`;
}

async function ensureFleetGraphAgentOAuthApp(params: {
  workspaceId: string;
  ownerUserId: string;
  clientId: string;
}): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO oauth_apps (
       workspace_id, owner_user_id, name, client_id, client_secret_hash,
       client_type, redirect_uris, requested_scopes
     )
     VALUES ($1, $2, 'FleetGraph Agent', $3, $4, 'confidential', $5, $6)
     ON CONFLICT (client_id) DO UPDATE SET
       client_type = 'confidential',
       client_secret_hash = EXCLUDED.client_secret_hash,
       requested_scopes = EXCLUDED.requested_scopes,
       updated_at = now()
     RETURNING id`,
    [
      params.workspaceId,
      params.ownerUserId,
      params.clientId,
      hashOAuthClientSecret(`fleetgraph-agent-token-mint-disabled:${params.workspaceId}`),
      ['https://ship.local/fleetgraph-agent/oauth-placeholder'],
      FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
    ]
  );

  const appId = result.rows[0]?.id;
  if (!appId) {
    throw new FleetGraphPublicApiConfigError(
      'PUBLIC_API_TOKEN_ISSUE_FAILED',
      'FleetGraph OAuth app could not be resolved'
    );
  }

  return appId;
}
