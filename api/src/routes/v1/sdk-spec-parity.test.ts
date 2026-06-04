import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SDK_PUBLIC_ROUTE_METHODS,
  ShipClient,
} from '@ship/sdk';
import { generatePublicOpenApiDocument } from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import { toPublicOpenApiPath } from '../../platform/openapi/publicRoute.js';
import './index.js';

const sdkPublicRouteMethods = SDK_PUBLIC_ROUTE_METHODS as readonly SdkPublicRouteContract[];

describe('SDK public route parity', () => {
  it('confirms every authenticated public route has a route-map entry and SDK helper', () => {
    const sdkRoutes = new Map(
      sdkPublicRouteMethods.map((route) => [`${route.method} ${route.path}`, route])
    );

    const mvpRoutes = publicRouteRegistry
      .list()
      .filter((route) => route.authRequired);

    expect(mvpRoutes.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
      [...sdkRoutes.keys()].sort()
    );

    for (const route of mvpRoutes) {
      const sdkRoute = sdkRoutes.get(`${route.method} ${route.path}`);
      expect(sdkRoute?.sdkMethod).toMatch(/^ShipClient\./);
      expect(resolveSdkHelper(sdkRoute?.sdkMethod)).toEqual(expect.any(Function));
    }
  });

  it('keeps SDK request and response contracts aligned with generated OpenAPI schemas', () => {
    const routes = publicRouteRegistry.list();
    const routeByKey = new Map(routes.map((route) => [`${route.method} ${route.path}`, route]));
    const document = generatePublicOpenApiDocument(routes);

    for (const sdkRoute of sdkPublicRouteMethods) {
      const route = routeByKey.get(`${sdkRoute.method} ${sdkRoute.path}`);
      expect(route).toBeDefined();

      const operation = document.paths?.[toPublicOpenApiPath(sdkRoute.path)]?.[
        sdkRoute.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete'
      ] as unknown as OpenApiOperation | undefined;
      expect(operation).toBeDefined();

      expect(parameterNames(operation, 'path')).toEqual([...(sdkRoute.request.params ?? [])].sort());
      expect(parameterNames(operation, 'query')).toEqual([...(sdkRoute.request.query ?? [])].sort());
      expect(schemaPropertyNames(requestBodySchema(operation))).toEqual(
        [...(sdkRoute.request.body ?? [])].sort()
      );

      expect(operation?.['x-paginated']).toBe(sdkRoute.response.paginated);
      expect(route?.paginated).toBe(sdkRoute.response.paginated);

      const successResponse = operation?.responses?.[String(sdkRoute.response.status)];
      expect(successResponse).toBeDefined();
      expect(schemaPropertyNames(jsonResponseSchema(successResponse))).toEqual(
        [...(sdkRoute.response.fields ?? [])].sort()
      );

      if (sdkRoute.response.paginated) {
        const responseSchema = jsonResponseSchema(successResponse);
        expect(responseSchema?.properties?.data?.type).toBe('array');
        expect(responseSchema?.properties?.next_cursor).toBeDefined();
      }

      expect(route?.errorResponses.length).toBeGreaterThan(0);
      for (const errorResponse of route?.errorResponses ?? []) {
        const errorSchema = jsonResponseSchema(operation?.responses?.[String(errorResponse.status)]);
        expect(schemaPropertyNames(errorSchema)).toEqual(['code', 'details', 'message', 'request_id']);
        expect(JSON.stringify(errorSchema?.properties?.code)).toContain(errorResponse.code);
      }
    }
  });

  it('keeps SDK helpers wired to the mapped public route methods and paths', async () => {
    for (const sdkRoute of sdkPublicRouteMethods) {
      const responseBody = sdkRoute.response.status === 204 ? null : '{}';
      const fetchMock = vi.fn(async () => new Response(responseBody, {
        status: sdkRoute.response.status === 204 ? 204 : 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      const client = new ShipClient({
        baseUrl: 'https://ship.example.com',
        token: 'pf_at_test',
        fetch: fetchMock as unknown as typeof fetch,
      });

      await invokeSdkHelper(client, sdkRoute.sdkMethod);

      const [url, init] = ((fetchMock.mock.calls as unknown as Array<[URL, RequestInit]>)[0] ?? []);
      expect(init?.method).toBe(sdkRoute.method);
      expect(url?.pathname).toBe(`/api/v1${sdkRoute.path.replace(/:id/g, 'resource%2Fid')}`);
    }
  });

  it('keeps committed docs/openapi.json in sync with generated public OpenAPI', () => {
    const generated = generatePublicOpenApiDocument(publicRouteRegistry.list());
    const committed = JSON.parse(readFileSync(resolve(process.cwd(), '../docs/openapi.json'), 'utf8'));

    expect(committed).toEqual(generated);
  });
});

function resolveSdkHelper(sdkMethod: string | undefined): unknown {
  if (!sdkMethod) {
    return undefined;
  }

  const client = new ShipClient({
    baseUrl: 'https://ship.example.com',
    token: 'pf_at_test',
    fetch: (async () => new Response('{}')) as typeof fetch,
  });
  const [root, ...parts] = sdkMethod.split('.');
  if (root !== 'ShipClient') {
    return undefined;
  }

  return parts.reduce<unknown>((target, part) => {
    if ((typeof target !== 'object' && typeof target !== 'function') || target === null) {
      return undefined;
    }

    return (target as Record<string, unknown>)[part];
  }, client);
}

async function invokeSdkHelper(client: ShipClient, sdkMethod: string): Promise<unknown> {
  switch (sdkMethod) {
    case 'ShipClient.me':
      return client.me();
    case 'ShipClient.documents.list':
      return client.documents.list({ cursor: 'cursor', limit: 25 });
    case 'ShipClient.agent.getFleetGraphContext':
      return client.agent.getFleetGraphContext({ document_id: '00000000-0000-4000-8000-000000000001' });
    case 'ShipClient.agent.listFleetGraphProactiveCandidates':
      return client.agent.listFleetGraphProactiveCandidates();
    case 'ShipClient.agent.getFleetGraphUseCaseContext':
      return client.agent.getFleetGraphUseCaseContext({
        document_id: '00000000-0000-4000-8000-000000000001',
        use_case: 'weekly_plan_quality',
        user_message: 'Check this plan',
      });
    case 'ShipClient.documents.get':
      return client.documents.get('resource/id');
    case 'ShipClient.documents.create':
      return client.documents.create({ title: 'Doc', content: { type: 'doc' } });
    case 'ShipClient.issues.list':
      return client.issues.list({
        assignee_id: 'unassigned',
        cursor: 'cursor',
        limit: 25,
        priority: 'high',
        state: 'todo',
      });
    case 'ShipClient.issues.get':
      return client.issues.get('resource/id');
    case 'ShipClient.issues.create':
      return client.issues.create({ title: 'Issue' });
    case 'ShipClient.issues.update':
      return client.issues.update('resource/id', { priority: 'urgent' });
    case 'ShipClient.issues.updateStatus':
      return client.issues.updateStatus('resource/id', { state: 'done' });
    case 'ShipClient.issues.assign':
      return client.issues.assign('resource/id', { assignee_id: '00000000-0000-4000-8000-000000000001' });
    case 'ShipClient.sprints.list':
      return client.sprints.list({ cursor: 'cursor', limit: 25, status: 'active' });
    case 'ShipClient.sprints.get':
      return client.sprints.get('resource/id');
    case 'ShipClient.sprints.start':
      return client.sprints.start('resource/id');
    case 'ShipClient.sprints.complete':
      return client.sprints.complete('resource/id');
    case 'ShipClient.webhooks.list':
      return client.webhooks.list({ cursor: 'cursor', limit: 25 });
    case 'ShipClient.webhooks.create':
      return client.webhooks.create({
        event_types: ['issue.created'],
        target_url: 'https://example.com/webhook',
      });
    case 'ShipClient.webhooks.update':
      return client.webhooks.update('resource/id', { active: false });
    case 'ShipClient.webhooks.delete':
      return client.webhooks.delete('resource/id');
    case 'ShipClient.webhooks.rotate':
      return client.webhooks.rotate('resource/id');
    case 'ShipClient.webhooks.listDeliveries':
      return client.webhooks.listDeliveries({ cursor: 'cursor', limit: 25 });
    case 'ShipClient.webhooks.replayDelivery':
      return client.webhooks.replayDelivery('resource/id');
    default:
      throw new Error(`No parity invocation sample for ${sdkMethod}`);
  }
}

function parameterNames(operation: OpenApiOperation | undefined, location: 'path' | 'query'): string[] {
  return (operation?.parameters ?? [])
    .filter((parameter) => parameter.in === location)
    .map((parameter) => parameter.name)
    .sort();
}

function requestBodySchema(operation: OpenApiOperation | undefined): OpenApiSchema | undefined {
  return operation?.requestBody?.content?.['application/json']?.schema;
}

function jsonResponseSchema(response: OpenApiResponse | undefined): OpenApiSchema | undefined {
  return response?.content?.['application/json']?.schema;
}

function schemaPropertyNames(schema: OpenApiSchema | undefined): string[] {
  return Object.keys(schema?.properties ?? {}).sort();
}

type OpenApiOperation = {
  parameters?: OpenApiParameter[];
  requestBody?: {
    content?: {
      'application/json'?: {
        schema?: OpenApiSchema;
      };
    };
  };
  responses?: Record<string, OpenApiResponse>;
  'x-paginated'?: boolean;
};

type OpenApiParameter = {
  in: string;
  name: string;
};

type OpenApiResponse = {
  content?: {
    'application/json'?: {
      schema?: OpenApiSchema;
    };
  };
};

type OpenApiSchema = {
  type?: string;
  properties?: Record<string, OpenApiSchema>;
};

type SdkPublicRouteContract = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: `/${string}`;
  sdkMethod: string;
  request: {
    params?: readonly string[];
    query?: readonly string[];
    body?: readonly string[];
  };
  response: {
    status: number;
    fields?: readonly string[];
    paginated: boolean;
  };
};
