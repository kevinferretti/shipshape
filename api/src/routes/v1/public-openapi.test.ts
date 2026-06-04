import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../app.js';
import { generatePublicOpenApiDocument } from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import {
  toPublicOpenApiPath,
  type PublicRouteMetadata,
} from '../../platform/openapi/publicRoute.js';
import { swaggerSpec } from '../../swagger.js';

const OpenApi31DocumentSchema = z.object({
  openapi: z.literal('3.1.0'),
  info: z.object({
    title: z.string(),
    version: z.string(),
  }),
  servers: z.array(z.object({ url: z.string() })).min(1),
  paths: z.record(z.record(z.object({
    operationId: z.string(),
    responses: z.record(z.object({ description: z.string() })),
  }).passthrough())),
  components: z.object({
    schemas: z.record(z.unknown()).optional(),
    securitySchemes: z.record(z.unknown()).optional(),
  }).optional(),
}).passthrough();

describe('public v1 OpenAPI', () => {
  it('generates an OpenAPI 3.1 document in-process', () => {
    const document = generatePublicOpenApiDocument(publicRouteRegistry.list());

    expect(() => OpenApi31DocumentSchema.parse(document)).not.toThrow();
    expect(document.openapi).toBe('3.1.0');
    expect(document.paths?.['/openapi.json']?.get?.operationId).toBe('get_public_openapi');
    expect(document.paths?.['/openapi.json']?.get?.security).toEqual([]);
    expect(document.paths?.['/me']?.get?.security).toEqual([{ bearerAuth: [] }]);
  });

  it('generates paths from public route metadata without drift', () => {
    const document = generatePublicOpenApiDocument(publicRouteRegistry.list());
    const metadataPaths = [...new Set(publicRouteRegistry
      .list()
      .map((route) => toPublicOpenApiPath(route.path)))]
      .sort();
    const openApiPaths = Object.keys(document.paths ?? {}).sort();

    expect(openApiPaths).toEqual(metadataPaths);
  });

  it('translates Express route parameters to OpenAPI path parameters', () => {
    const parameterizedRoute: PublicRouteMetadata = {
      method: 'GET',
      path: '/plugins/:pluginId',
      operationId: 'get_plugin',
      summary: 'Get plugin',
      requiredScope: 'documents:read',
      authRequired: true,
      schemas: {
        params: z.object({ pluginId: z.string() }),
      },
      errorResponses: [],
      paginated: false,
    };

    const document = generatePublicOpenApiDocument([parameterizedRoute]);

    expect(document.paths?.['/plugins/{pluginId}']?.get?.operationId).toBe('get_plugin');
    expect(document.paths?.['/plugins/:pluginId']).toBeUndefined();
  });

  it('narrows generated error responses to the declared error code', () => {
    const route: PublicRouteMetadata = {
      method: 'GET',
      path: '/error-code-test',
      operationId: 'get_error_code_test',
      summary: 'Error code test route',
      requiredScope: null,
      authRequired: false,
      errorResponses: [
        {
          status: 500,
          code: 'server_error',
          description: 'Server failure',
        },
      ],
      paginated: false,
    };

    const document = generatePublicOpenApiDocument([route]);
    const schema = document.paths?.['/error-code-test']?.get?.responses?.['500']?.content?.[
      'application/json'
    ]?.schema;

    expect(schema).toMatchObject({
      properties: {
        code: {
          enum: ['server_error'],
        },
      },
    });
  });

  it('keeps scoped routes valid for an HTTP bearer security scheme', () => {
    const scopedRoute: PublicRouteMetadata = {
      method: 'GET',
      path: '/scoped-test',
      operationId: 'get_scoped_test',
      summary: 'Scoped test route',
      requiredScope: 'documents:read',
      authRequired: true,
      errorResponses: [],
      paginated: false,
    };
    const document = generatePublicOpenApiDocument([scopedRoute]);

    expect(document.components?.securitySchemes?.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(document.paths?.['/scoped-test']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths?.['/scoped-test']?.get?.['x-required-scope']).toBe('documents:read');
    expect(document.paths?.['/scoped-test']?.get?.['x-required-scopes']).toEqual(['documents:read']);
  });

  it('represents routes that require multiple OAuth scopes', () => {
    const scopedRoute: PublicRouteMetadata = {
      method: 'GET',
      path: '/multi-scoped-test',
      operationId: 'get_multi_scoped_test',
      summary: 'Multi-scoped test route',
      requiredScope: null,
      requiredScopes: ['documents:read', 'issues:read'],
      authRequired: true,
      errorResponses: [],
      paginated: false,
    };
    const document = generatePublicOpenApiDocument([scopedRoute]);

    expect(document.paths?.['/multi-scoped-test']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths?.['/multi-scoped-test']?.get?.['x-required-scope']).toBeNull();
    expect(document.paths?.['/multi-scoped-test']?.get?.['x-required-scopes']).toEqual([
      'documents:read',
      'issues:read',
    ]);
  });

  it('represents OAuth-required routes that do not require a specific scope', () => {
    const authOnlyRoute: PublicRouteMetadata = {
      method: 'GET',
      path: '/auth-only-test',
      operationId: 'get_auth_only_test',
      summary: 'Auth-only test route',
      requiredScope: null,
      authRequired: true,
      errorResponses: [],
      paginated: false,
    };
    const document = generatePublicOpenApiDocument([authOnlyRoute]);

    expect(document.paths?.['/auth-only-test']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths?.['/auth-only-test']?.get?.['x-required-scope']).toBeNull();
  });

  it('keeps the internal OpenAPI spec on 3.0', () => {
    expect(() => createApp()).not.toThrow();
    expect(swaggerSpec.openapi).toBe('3.0.0');
  });
});
