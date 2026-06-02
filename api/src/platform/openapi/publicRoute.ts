import type { AnyZodObject, z } from 'zod';
import type { ApiErrorCode } from '../api-errors/ApiError.js';
import { scopeRegistry, type PublicScope } from '../scopes/ScopeRegistry.js';
import { publicRouteRegistry } from './publicRegistry.js';

export type PublicHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type PublicRouteSchema = {
  params?: AnyZodObject;
  query?: AnyZodObject;
  body?: z.ZodTypeAny;
  response?: z.ZodTypeAny;
};

export type PublicRouteErrorResponse = {
  status: number;
  code: ApiErrorCode;
  description: string;
};

export type PublicRouteMetadata = {
  method: PublicHttpMethod;
  path: `/${string}`;
  operationId: string;
  summary: string;
  description?: string;
  tags?: string[];
  requiredScope: PublicScope | null;
  authRequired: boolean;
  schemas?: PublicRouteSchema;
  successStatus?: number;
  errorResponses: readonly PublicRouteErrorResponse[];
  paginated: boolean;
};

export function definePublicRoute(metadata: PublicRouteMetadata): PublicRouteMetadata {
  if (metadata.path.includes('{') || metadata.path.includes('}')) {
    throw new Error(
      `Public route path must use Express parameter syntax like "/resources/:id": ${metadata.path}`
    );
  }

  if (metadata.requiredScope) {
    scopeRegistry.assertRegistered(metadata.requiredScope);
  }

  if (metadata.requiredScope && !metadata.authRequired) {
    throw new Error(`Public route with required scope must require auth: ${metadata.method} ${metadata.path}`);
  }

  return publicRouteRegistry.register(metadata);
}

export function toPublicOpenApiPath(expressPath: PublicRouteMetadata['path']): `/${string}` {
  return expressPath.replace(
    /:([A-Za-z0-9_]+)(\([^/]*\))?/g,
    '{$1}'
  ) as `/${string}`;
}
