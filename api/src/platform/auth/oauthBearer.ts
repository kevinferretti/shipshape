import type { NextFunction, Request, Response } from 'express';
import { pool } from '../../db/client.js';
import { ApiError } from '../api-errors/ApiError.js';
import { getPublicRequestId } from '../api-errors/requestId.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import type { PublicAuthContext } from '../scopes/requireScope.js';
import { mergePublicApiRequestContext } from '../public-api/requestContext.js';

const FLEETGRAPH_AGENT_CLIENT_ID_PREFIX = 'ship_oac_fleetgraph_agent_';

export type PublicAuthenticatedRequest = Request & {
  publicAuth?: PublicAuthContext;
};

export async function oauthBearerMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const authorization = req.headers.authorization;

  if (!authorization) {
    next(new ApiError('missing_bearer', 'Missing OAuth bearer token'));
    return;
  }

  const parts = authorization.split(/\s+/);
  if (parts.length !== 2 || parts[0] !== 'Bearer' || parts[1]?.trim().length === 0) {
    next(new ApiError('malformed_bearer', 'Malformed OAuth bearer token'));
    return;
  }

  const bearerToken = parts[1] ?? '';
  const tokenHash = hashOAuthToken(bearerToken);

  try {
    const result = await pool.query(
      `SELECT
         t.id AS token_id,
         t.client_id,
         t.user_id,
         t.workspace_id,
         t.scopes,
         t.expires_at,
         t.revoked_at,
         a.id AS app_id,
         a.name AS app_name,
         a.revoked_at AS app_revoked_at,
         u.email,
         u.name AS user_name,
         w.name AS workspace_name,
         wm.role AS workspace_role
       FROM oauth_access_tokens t
       JOIN oauth_apps a ON (
         (t.oauth_app_id IS NOT NULL AND a.id = t.oauth_app_id AND a.client_id = t.client_id)
         OR (
           t.oauth_app_id IS NULL
           AND LEFT(t.client_id, LENGTH($2)) <> $2
           AND a.client_id = t.client_id
         )
       )
       JOIN users u ON u.id = t.user_id
       JOIN workspaces w ON w.id = t.workspace_id
       LEFT JOIN workspace_memberships wm
         ON wm.workspace_id = t.workspace_id AND wm.user_id = t.user_id
       WHERE t.token_hash = $1`,
      [tokenHash, FLEETGRAPH_AGENT_CLIENT_ID_PREFIX]
    );

    const row = result.rows[0];
    if (!row || row.revoked_at) {
      next(new ApiError('invalid_token', 'OAuth bearer token is invalid'));
      return;
    }

    if (new Date(row.expires_at).getTime() <= Date.now()) {
      next(new ApiError('token_expired', 'OAuth bearer token has expired'));
      return;
    }

    if (row.app_revoked_at) {
      next(new ApiError('revoked_app', 'OAuth app has been revoked'));
      return;
    }

    if (!row.workspace_role) {
      next(new ApiError('membership_invalid', 'Workspace membership is no longer valid'));
      return;
    }

    const publicAuth = {
      app: {
        id: row.app_id,
        clientId: row.client_id,
        name: row.app_name,
      },
      user: {
        id: row.user_id,
        email: row.email,
        name: row.user_name,
      },
      workspace: {
        id: row.workspace_id,
        name: row.workspace_name,
        role: row.workspace_role,
      },
      scopes: row.scopes ?? [],
      tokenId: row.token_id,
      requestId: getPublicRequestId(req),
    };

    (req as PublicAuthenticatedRequest).publicAuth = publicAuth;
    mergePublicApiRequestContext(req, {
      tokenHash,
      tokenId: publicAuth.tokenId,
      appId: publicAuth.app.id,
      clientId: publicAuth.app.clientId,
      userId: publicAuth.user.id,
      workspaceId: publicAuth.workspace.id,
      scopes: publicAuth.scopes,
    });

    next();
  } catch (error) {
    next(new ApiError('server_error', 'OAuth bearer authentication failed', { cause: error }));
  }
}
