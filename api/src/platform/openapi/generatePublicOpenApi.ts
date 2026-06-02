import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi,
  type RouteConfig,
} from '@asteasolutions/zod-to-openapi';
import type { OpenAPIObject } from 'openapi3-ts/oas31';
import { z } from 'zod';
import { PUBLIC_API_ERROR_CODES, type ApiErrorCode } from '../api-errors/ApiError.js';
import { toPublicOpenApiPath, type PublicRouteMetadata } from './publicRoute.js';

extendZodWithOpenApi(z);

export const PublicApiErrorSchema = z.object({
  code: z.enum(PUBLIC_API_ERROR_CODES),
  message: z.string(),
  details: z.union([z.record(z.unknown()), z.array(z.unknown())]),
  request_id: z.string(),
});

const JsonObjectSchema = z.record(z.unknown());

export function generatePublicOpenApiDocument(routes: PublicRouteMetadata[]): OpenAPIObject {
  const registry = new OpenAPIRegistry();

  registry.register('PublicApiError', PublicApiErrorSchema);
  registry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'OAuth 2.0 access token',
    description: 'OAuth bearer token issued by Ship.',
  });

  for (const route of routes) {
    registry.registerPath(toRouteConfig(route));
  }

  const generator = new OpenApiGeneratorV31(registry.definitions);

  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Ship Public API',
      version: '1.0.0',
      description: 'Contract-first public API for OAuth integrations.',
    },
    servers: [
      {
        url: '/api/v1',
        description: 'Public API base path',
      },
    ],
  });
}

function toRouteConfig(route: PublicRouteMetadata): RouteConfig {
  const responses: RouteConfig['responses'] = {
    [String(route.successStatus ?? 200)]: {
      description: 'Successful response',
      content: route.schemas?.response
        ? { 'application/json': { schema: route.schemas.response } }
        : undefined,
    },
  };

  for (const errorResponse of route.errorResponses) {
    responses[String(errorResponse.status)] = {
      description: errorResponse.description,
      content: {
        'application/json': {
          schema: publicApiErrorSchemaForCode(errorResponse.code),
        },
      },
    };
  }

  return {
    method: route.method.toLowerCase() as RouteConfig['method'],
    path: toPublicOpenApiPath(route.path),
    operationId: route.operationId,
    summary: route.summary,
    description: route.description,
    tags: route.tags,
    security: route.authRequired || route.requiredScope
      ? [{ bearerAuth: [] }]
      : [],
    request: {
      params: route.schemas?.params,
      query: route.schemas?.query,
      body: route.schemas?.body
        ? {
            content: {
              'application/json': {
                schema: route.schemas.body,
              },
            },
          }
        : undefined,
    },
    responses,
    'x-required-scope': route.requiredScope,
    'x-paginated': route.paginated,
  };
}

function publicApiErrorSchemaForCode(code: ApiErrorCode): z.ZodTypeAny {
  return PublicApiErrorSchema.extend({
    code: z.literal(code),
  });
}

export const PublicOpenApiResponseSchema = JsonObjectSchema;
