import express, { Request, Response, NextFunction } from 'express';
import cookie from 'cookie';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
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
  const hasSessionCookie =
    typeof req.cookies?.session_id === 'string' || hasRawSessionCookie(req.headers.cookie);

  if (!hasLegacyApiToken && !hasSessionCookie) {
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

export function publicRouteNotFound(_req: Request, _res: Response, next: NextFunction): void {
  next(new ApiError('not_found', 'Public API route not found'));
}

router.use(publicRouteNotFound);

router.use(publicErrorMiddleware);

export const publicV1Routes = publicRouteRegistry.list();

export default router;
