import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../app.js';
import { generatePublicOpenApiDocument } from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import type { PublicRouteMetadata } from '../../platform/openapi/publicRoute.js';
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
  });

  it('generates paths from public route metadata without drift', () => {
    const document = generatePublicOpenApiDocument(publicRouteRegistry.list());
    const metadataPaths = publicRouteRegistry.list().map((route) => route.path).sort();
    const openApiPaths = Object.keys(document.paths ?? {}).sort();

    expect(openApiPaths).toEqual(metadataPaths);
  });

  it('keeps scoped routes valid for an HTTP bearer security scheme', () => {
    const scopedRoute: PublicRouteMetadata = {
      method: 'GET',
      path: '/scoped-test',
      operationId: 'get_scoped_test',
      summary: 'Scoped test route',
      requiredScope: 'plugins:read',
      errorResponses: [],
      paginated: false,
    };
    const document = generatePublicOpenApiDocument([scopedRoute]);

    expect(document.components?.securitySchemes?.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
    });
    expect(document.paths?.['/scoped-test']?.get?.security).toEqual([{ bearerAuth: [] }]);
    expect(document.paths?.['/scoped-test']?.get?.['x-required-scope']).toBe('plugins:read');
  });

  it('keeps the internal OpenAPI spec on 3.0', () => {
    expect(() => createApp()).not.toThrow();
    expect(swaggerSpec.openapi).toBe('3.0.0');
  });
});
