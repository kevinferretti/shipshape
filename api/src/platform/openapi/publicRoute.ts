import type { AnyZodObject, z } from 'zod';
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
  code: string;
  description: string;
};

export type PublicRouteMetadata = {
  method: PublicHttpMethod;
  path: `/${string}`;
  operationId: string;
  summary: string;
  description?: string;
  tags?: string[];
  requiredScope: string | null;
  schemas?: PublicRouteSchema;
  successStatus?: number;
  errorResponses: readonly PublicRouteErrorResponse[];
  paginated: boolean;
};

export function definePublicRoute(metadata: PublicRouteMetadata): PublicRouteMetadata {
  return publicRouteRegistry.register(metadata);
}
