import { describe, expect, it, vi } from 'vitest';
import type { NextFunction, Request, Response } from 'express';
import { generatePublicOpenApiDocument, PublicApiErrorSchema } from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import { publicRouteRequiredScopes, toPublicOpenApiPath } from '../../platform/openapi/publicRoute.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import { publicRequestIdMiddleware } from '../../platform/api-errors/requestId.js';
import { requireScope } from '../../platform/scopes/requireScope.js';
import { PUBLIC_SCOPES, scopeRegistry } from '../../platform/scopes/ScopeRegistry.js';
import './index.js';

describe('public v1 route inventory', () => {
  it('registers the PRD public scopes as the scope source of truth', () => {
    expect(scopeRegistry.names()).toEqual([...PUBLIC_SCOPES]);
    expect(scopeRegistry.names()).toEqual([
      'documents:read',
      'documents:write',
      'issues:read',
      'issues:write',
      'sprints:read',
      'sprints:write',
      'webhooks:manage',
    ]);
  });

  it('covers every public route with scope metadata and OpenAPI entries', () => {
    const routes = publicRouteRegistry.list();
    const document = generatePublicOpenApiDocument(routes);

    expect(routes.length).toBeGreaterThan(0);

    for (const route of routes) {
      expect(route.method).toMatch(/^(GET|POST|PUT|PATCH|DELETE)$/);
      expect(route.path).toMatch(/^\//);
      expect(route.operationId).toBeTruthy();
      expect(route.summary).toBeTruthy();
      expect(typeof route.authRequired).toBe('boolean');
      expect(route.paginated).toEqual(expect.any(Boolean));

      const requiredScopes = publicRouteRequiredScopes(route);
      for (const requiredScope of requiredScopes) {
        expect(scopeRegistry.has(requiredScope)).toBe(true);
      }
      if (requiredScopes.length > 0) {
        expect(route.authRequired).toBe(true);
      }

      const openApiOperation = document.paths?.[toPublicOpenApiPath(route.path)]?.[
        route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'
      ];
      expect(openApiOperation?.operationId).toBe(route.operationId);
      expect(openApiOperation?.['x-required-scope']).toBe(route.requiredScope);
      expect(openApiOperation?.['x-required-scopes']).toEqual(requiredScopes);
      expect(openApiOperation?.['x-paginated']).toBe(route.paginated);
      expect(openApiOperation?.security).toEqual(
        route.authRequired || requiredScopes.length > 0 ? [{ bearerAuth: [] }] : []
      );

      if (route.paginated) {
        expect(route.schemas?.response).toBeDefined();
      }
    }
  });

  it('keeps declared public error responses in the ApiError response shape', () => {
    const routes = publicRouteRegistry.list();
    const document = generatePublicOpenApiDocument(routes);

    for (const route of routes) {
      const openApiOperation = document.paths?.[toPublicOpenApiPath(route.path)]?.[
        route.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'
      ];

      for (const errorResponse of route.errorResponses) {
        const schema = openApiOperation?.responses?.[String(errorResponse.status)]?.content?.[
          'application/json'
        ]?.schema;

        expect(schema).toMatchObject({
          properties: {
            code: expect.any(Object),
            message: expect.any(Object),
            details: expect.any(Object),
            request_id: expect.any(Object),
          },
        });
        expect(schema?.properties?.code?.enum).toContain(errorResponse.code);
      }
    }

    expect(() => PublicApiErrorSchema.parse({
      code: 'forbidden',
      message: 'Missing required scope: documents:write',
      details: { required_scope: 'documents:write' },
      request_id: 'req_inventory_error_shape',
    })).not.toThrow();
  });

  it('returns consistent ApiError shape for missing registered scopes', () => {
    const req = publicRequest({ 'x-request-id': 'req_inventory_scope_error' });
    const res = publicResponse();
    const next = vi.fn() as NextFunction;

    publicRequestIdMiddleware(req, res, () => undefined);
    requireScope('documents:write')(req, res, next);
    publicErrorMiddleware(vi.mocked(next).mock.calls[0]?.[0], req, res, vi.fn());

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      code: 'forbidden',
      message: 'Missing required scope: documents:write',
      details: { required_scope: 'documents:write' },
      request_id: 'req_inventory_scope_error',
    });
  });
});

function publicRequest(headers: Record<string, string> = {}): Request {
  return {
    headers,
    params: {},
    query: {},
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as Request;
}

function publicResponse(): Response {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
  };

  return res as unknown as Response;
}
