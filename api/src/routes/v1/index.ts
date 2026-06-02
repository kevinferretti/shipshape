import express, { Request, Response, NextFunction } from 'express';
import cookie from 'cookie';
import { z } from 'zod';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import {
  oauthBearerMiddleware,
  type PublicAuthenticatedRequest,
} from '../../platform/auth/oauthBearer.js';
import {
  generatePublicOpenApiDocument,
  PublicOpenApiResponseSchema,
} from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import { definePublicRoute } from '../../platform/openapi/publicRoute.js';

const router = express.Router();

export function rejectLegacyPublicAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const hasLegacyApiToken = typeof authHeader === 'string' && authHeader.startsWith('Bearer ship_');
  const hasAuthorizationHeader = typeof authHeader === 'string' && authHeader.length > 0;
  const hasSessionCookie =
    typeof req.cookies?.session_id === 'string' || hasRawSessionCookie(req.headers.cookie);

  if (!hasLegacyApiToken && (!hasSessionCookie || hasAuthorizationHeader)) {
    next();
    return;
  }

  next(new ApiError('unauthorized', 'Public API requires OAuth bearer authentication'));
}

function hasRawSessionCookie(cookieHeader: Request['headers']['cookie']): boolean {
  if (typeof cookieHeader !== 'string') {
    return false;
  }

  return typeof cookie.parse(cookieHeader).session_id === 'string';
}

export const publicOpenApiRoute = definePublicRoute({
  method: 'GET',
  path: '/openapi.json',
  operationId: 'get_public_openapi',
  summary: 'Get public OpenAPI document',
  description: 'Returns the OpenAPI 3.1 contract for the public Ship API.',
  tags: ['Metadata'],
  requiredScope: null,
  authRequired: false,
  schemas: {
    response: PublicOpenApiResponseSchema,
  },
  errorResponses: [
    {
      status: 500,
      code: 'server_error',
      description: 'OpenAPI document generation failed',
    },
  ],
  paginated: false,
});

router.use(rejectLegacyPublicAuth);

router.get(publicOpenApiRoute.path, (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(generatePublicOpenApiDocument(publicRouteRegistry.list()));
});

export const PublicMeResponseSchema = z.object({
  app: z.object({
    id: z.string().uuid(),
    clientId: z.string(),
    name: z.string(),
  }),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    name: z.string(),
  }),
  workspace: z.object({
    id: z.string().uuid(),
    name: z.string(),
    role: z.string(),
  }),
  scopes: z.array(z.string()),
  token_id: z.string().uuid(),
  request_id: z.string(),
});

export const publicMeRoute = definePublicRoute({
  method: 'GET',
  path: '/me',
  operationId: 'get_public_me',
  summary: 'Get OAuth-authenticated user context',
  description: 'Returns the app, user, workspace, token, request, and granted scope context for the current OAuth access token.',
  tags: ['Identity'],
  requiredScope: null,
  authRequired: true,
  schemas: {
    response: PublicMeResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 401,
      code: 'malformed_bearer',
      description: 'OAuth bearer token is malformed',
    },
    {
      status: 401,
      code: 'invalid_token',
      description: 'OAuth bearer token is invalid',
    },
    {
      status: 401,
      code: 'token_expired',
      description: 'OAuth bearer token is expired',
    },
    {
      status: 401,
      code: 'revoked_app',
      description: 'OAuth app has been revoked',
    },
    {
      status: 401,
      code: 'membership_invalid',
      description: 'Workspace membership is no longer valid',
    },
  ],
  paginated: false,
});

router.get(publicMeRoute.path, oauthBearerMiddleware, (req, res) => {
  const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
  if (!publicAuth) {
    throw new Error('Public auth context missing after OAuth bearer middleware');
  }

  res.json({
    app: publicAuth.app,
    user: publicAuth.user,
    workspace: publicAuth.workspace,
    scopes: publicAuth.scopes,
    token_id: publicAuth.tokenId,
    request_id: publicAuth.requestId,
  });
});

export function publicRouteNotFound(_req: Request, _res: Response, next: NextFunction): void {
  next(new ApiError('not_found', 'Public API route not found'));
}

router.use(publicRouteNotFound);

router.use(publicErrorMiddleware);

export const publicV1Routes = publicRouteRegistry.list();

export default router;
