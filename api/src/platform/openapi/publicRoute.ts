import type { z } from 'zod';

export type PublicHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type PublicRouteSchema = {
  params?: z.ZodTypeAny;
  query?: z.ZodTypeAny;
  body?: z.ZodTypeAny;
  response?: z.ZodTypeAny;
};

export type PublicRouteMetadata = {
  method: PublicHttpMethod;
  path: `/${string}`;
  operationId: string;
  summary: string;
  description?: string;
  tags?: string[];
  scopes: readonly string[];
  schemas?: PublicRouteSchema;
};

export function definePublicRoute(metadata: PublicRouteMetadata): PublicRouteMetadata {
  return metadata;
}
