import { performance } from 'node:perf_hooks';
import type { NextFunction, Request, Response } from 'express';
import { pool } from '../../db/client.js';
import { getPublicRequestId } from '../api-errors/requestId.js';
import { publicRouteRegistry } from '../openapi/publicRegistry.js';
import { publicRouteRequiredScopes, type PublicRouteMetadata } from '../openapi/publicRoute.js';
import type { PublicAuthenticatedRequest } from '../auth/oauthBearer.js';
import { getPublicApiRequestContext, mergePublicApiRequestContext } from './requestContext.js';

export function publicApiAuditMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const startedAt = performance.now();

  res.on('finish', () => {
    persistPublicApiAudit(req, res, startedAt).catch((error) => {
      console.error('Failed to log public API audit event:', error);
    });
  });

  next();
}

async function persistPublicApiAudit(req: Request, res: Response, startedAt: number): Promise<void> {
  const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
  if (publicAuth) {
    mergePublicApiRequestContext(req, {
      appId: publicAuth.app.id,
      clientId: publicAuth.app.clientId,
      userId: publicAuth.user.id,
      workspaceId: publicAuth.workspace.id,
      scopes: publicAuth.scopes,
      tokenId: publicAuth.tokenId,
    });
  }

  const context = getPublicApiRequestContext(req);
  const route = publicRouteForRequest(req);
  const latencyMs = Math.max(0, Math.round((performance.now() - startedAt) * 1000) / 1000);
  const ipAddress = req.ip || req.socket?.remoteAddress || null;
  const userAgent = req.get('user-agent') || null;

  await pool.query<never>(
    `INSERT INTO public_api_audit_logs (
       workspace_id, oauth_app_id, client_id, user_id, token_id, method, route,
       required_scope, status_code, latency_ms, request_id, ip_address, user_agent
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      context.workspaceId ?? null,
      context.appId ?? null,
      context.clientId ?? null,
      context.userId ?? null,
      context.tokenId ?? null,
      req.method,
      route.route,
      route.requiredScope,
      res.statusCode,
      latencyMs,
      getPublicRequestId(req),
      ipAddress,
      userAgent,
    ]
  );
}

function publicRouteForRequest(req: Request): { route: string; requiredScope: string | null } {
  const routePath = typeof req.route?.path === 'string' ? req.route.path : null;
  const metadata = routePath ? findRouteMetadata(req.method, routePath) : null;
  if (metadata) {
    const requiredScopes = publicRouteRequiredScopes(metadata);
    return {
      route: `${metadata.method} /api/v1${metadata.path}`,
      requiredScope: requiredScopes.length > 0 ? requiredScopes.join(' ') : null,
    };
  }

  const pathname = (req.originalUrl || req.url || '').split('?')[0] || '/api/v1';
  return {
    route: `${req.method} ${pathname}`,
    requiredScope: null,
  };
}

function findRouteMetadata(method: string, routePath: string): PublicRouteMetadata | null {
  return publicRouteRegistry.list().find(route => (
    route.method === method && route.path === routePath
  )) ?? null;
}
