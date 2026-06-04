import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  BrowserLocalStorageTokenStore,
  FileTokenStore,
  MemoryTokenStore,
  ShipClient,
  ShipApiError,
  ShipAuthError,
  ShipHttpError,
  ShipNetworkError,
  ShipNotFoundError,
  ShipRateLimitError,
  ShipServerError,
  ShipValidationError,
  SUPPORTED_WEBHOOK_EVENT_TYPES,
} from '../index.js';

describe('ShipClient', () => {
  it('calls me through the public API with bearer auth', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      app: { id: 'app-id', clientId: 'ship_oac_test', name: 'Test app' },
      user: { id: 'user-id', email: 'user@example.com', name: 'User' },
      workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
      scopes: ['documents:read'],
      token_id: 'token-id',
      request_id: 'req_sdk_me',
    }));

    const client = new ShipClient({
      baseUrl: 'https://ship.example.com/',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.me()).resolves.toMatchObject({
      user: { email: 'user@example.com' },
      request_id: 'req_sdk_me',
    });
    expect(fetchMock).toHaveBeenCalledWith(new URL('https://ship.example.com/api/v1/me'), {
      method: 'GET',
      headers: {
        Authorization: 'Bearer pf_at_test',
      },
      body: undefined,
    });
  });

  it('preserves path-prefixed browser proxy base URLs', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      app: { id: 'app-id', clientId: 'ship_oac_test', name: 'Test app' },
      user: { id: 'user-id', email: 'user@example.com', name: 'User' },
      workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
      scopes: ['documents:read'],
      token_id: 'token-id',
      request_id: 'req_sdk_me',
    }));
    const client = new ShipClient({
      baseUrl: 'https://demo.example.com/ship',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.me();

    expect(fetchMock).toHaveBeenCalledWith(new URL('https://demo.example.com/ship/api/v1/me'), expect.any(Object));
  });

  it('encodes document list query parameters', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ data: [], next_cursor: null }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.documents.list({ limit: 25, cursor: 'cursor/value' });

    const url = fetchMock.mock.calls[0]?.[0] as URL;
    expect(url.pathname).toBe('/api/v1/documents');
    expect(url.searchParams.get('limit')).toBe('25');
    expect(url.searchParams.get('cursor')).toBe('cursor/value');
  });

  it('sends FleetGraph agent read requests through the public API', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/api/v1/agent/fleetgraph/proactive-candidates') {
        return jsonResponse({ data: [] });
      }
      if (url.pathname === '/api/v1/agent/fleetgraph/use-case-context') {
        return jsonResponse({ context: { use_case: url.searchParams.get('use_case') } });
      }

      return jsonResponse({
        workspace: {
          id: 'workspace-id',
          name: 'Workspace',
          sprint_start_date: '2026-01-01',
        },
        context: null,
      });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.agent.getFleetGraphContext({ document_id: 'document-id' })).resolves.toMatchObject({
      workspace: { id: 'workspace-id' },
      context: null,
    });
    await expect(client.agent.listFleetGraphProactiveCandidates()).resolves.toEqual({ data: [] });
    await expect(client.agent.getFleetGraphUseCaseContext({
      document_id: 'document-id',
      use_case: 'weekly_plan_quality',
      user_message: 'Check this plan',
    })).resolves.toEqual({ context: { use_case: 'weekly_plan_quality' } });

    const contextUrl = fetchMock.mock.calls[0]?.[0] as URL;
    expect(contextUrl.pathname).toBe('/api/v1/agent/fleetgraph/context');
    expect(contextUrl.searchParams.get('document_id')).toBe('document-id');
    expect((fetchMock.mock.calls[1]?.[0] as URL).pathname).toBe('/api/v1/agent/fleetgraph/proactive-candidates');
    const useCaseUrl = fetchMock.mock.calls[2]?.[0] as URL;
    expect(useCaseUrl.pathname).toBe('/api/v1/agent/fleetgraph/use-case-context');
    expect(useCaseUrl.searchParams.get('document_id')).toBe('document-id');
    expect(useCaseUrl.searchParams.get('use_case')).toBe('weekly_plan_quality');
    expect(useCaseUrl.searchParams.get('user_message')).toBe('Check this plan');
  });

  it('sends document create requests as JSON', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      id: 'doc-id',
      document_type: 'wiki',
      title: 'Created',
      content: { type: 'doc' },
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }, { status: 201 }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await client.documents.create({ title: 'Created', content: { type: 'doc' } });

    expect(fetchMock).toHaveBeenCalledWith(expect.any(URL), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer pf_at_test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'Created', content: { type: 'doc' } }),
    });
  });

  it('sends issue resource requests through the public API', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/api/v1/issues/issue%2Fid/assign') {
        return jsonResponse({
          id: 'issue-id',
          title: 'Unowned issue',
          assignee_id: 'assignee-id',
          updated_at: '2026-01-01T00:00:00.000Z',
        });
      }
      if (url.pathname === '/api/v1/issues/issue%2Fid/status') {
        return jsonResponse(shipIssue({ state: 'done' }));
      }
      if (url.pathname === '/api/v1/issues/issue%2Fid' && init?.method === 'PATCH') {
        return jsonResponse(shipIssue({ priority: 'urgent' }));
      }
      if (url.pathname === '/api/v1/issues/issue%2Fid') {
        return jsonResponse(shipIssue());
      }
      if (url.pathname === '/api/v1/issues' && init?.method === 'POST') {
        return jsonResponse(shipIssue({ id: 'created-issue-id' }), { status: 201 });
      }
      return jsonResponse({ data: [shipIssue()], next_cursor: 'next' });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.issues.list({ limit: 25, state: 'todo', assignee_id: 'unassigned' })).resolves.toMatchObject({
      next_cursor: 'next',
      data: [{ id: 'issue-id' }],
    });
    await expect(client.issues.get('issue/id')).resolves.toMatchObject({ id: 'issue-id' });
    await expect(client.issues.create({ title: 'Created issue' })).resolves.toMatchObject({ id: 'created-issue-id' });
    await expect(client.issues.update('issue/id', {
      priority: 'urgent',
      expected_updated_at: '2026-06-04T12:00:00.000Z',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    })).resolves.toMatchObject({ priority: 'urgent' });
    await expect(client.issues.updateStatus('issue/id', { state: 'done' })).resolves.toMatchObject({ state: 'done' });
    await expect(client.issues.assign('issue/id', { assignee_id: 'assignee-id' })).resolves.toMatchObject({
      id: 'issue-id',
      assignee_id: 'assignee-id',
    });

    const listUrl = fetchMock.mock.calls[0]?.[0] as URL;
    expect(listUrl.pathname).toBe('/api/v1/issues');
    expect(listUrl.searchParams.get('limit')).toBe('25');
    expect(listUrl.searchParams.get('state')).toBe('todo');
    expect(listUrl.searchParams.get('assignee_id')).toBe('unassigned');
    expect(fetchMock.mock.calls.map(([url, init]) => [
      (url as URL).pathname,
      init?.method,
      init?.body,
    ])).toEqual([
      ['/api/v1/issues', 'GET', undefined],
      ['/api/v1/issues/issue%2Fid', 'GET', undefined],
      ['/api/v1/issues', 'POST', JSON.stringify({ title: 'Created issue' })],
      ['/api/v1/issues/issue%2Fid', 'PATCH', JSON.stringify({
        priority: 'urgent',
        expected_updated_at: '2026-06-04T12:00:00.000Z',
        content: { type: 'doc', content: [{ type: 'paragraph' }] },
      })],
      ['/api/v1/issues/issue%2Fid/status', 'PATCH', JSON.stringify({ state: 'done' })],
      ['/api/v1/issues/issue%2Fid/assign', 'POST', JSON.stringify({ assignee_id: 'assignee-id' })],
    ]);
  });

  it('sends sprint resource requests through the public API', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/api/v1/sprints/sprint%2Fid/start') {
        return jsonResponse(shipSprint({ status: 'active', snapshot_issue_count: 2 }));
      }
      if (url.pathname === '/api/v1/sprints/sprint%2Fid/complete') {
        return jsonResponse(shipSprint({ status: 'completed' }));
      }
      if (url.pathname === '/api/v1/sprints/sprint%2Fid') {
        return jsonResponse(shipSprint());
      }
      return jsonResponse({ data: [shipSprint()], next_cursor: null });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.sprints.list({ limit: 10, status: 'planning' })).resolves.toMatchObject({
      data: [{ id: 'sprint-id' }],
    });
    await expect(client.sprints.get('sprint/id')).resolves.toMatchObject({ id: 'sprint-id' });
    await expect(client.sprints.start('sprint/id')).resolves.toMatchObject({
      status: 'active',
      snapshot_issue_count: 2,
    });
    await expect(client.sprints.complete('sprint/id')).resolves.toMatchObject({ status: 'completed' });

    const listUrl = fetchMock.mock.calls[0]?.[0] as URL;
    expect(listUrl.pathname).toBe('/api/v1/sprints');
    expect(listUrl.searchParams.get('limit')).toBe('10');
    expect(listUrl.searchParams.get('status')).toBe('planning');
    expect(fetchMock.mock.calls.map(([url, init]) => [
      (url as URL).pathname,
      init?.method,
    ])).toEqual([
      ['/api/v1/sprints', 'GET'],
      ['/api/v1/sprints/sprint%2Fid', 'GET'],
      ['/api/v1/sprints/sprint%2Fid/start', 'POST'],
      ['/api/v1/sprints/sprint%2Fid/complete', 'POST'],
    ]);
  });

  it('iterates document, issue, and sprint pages until cursors are exhausted', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));

      if (url.pathname === '/api/v1/documents') {
        return jsonResponse({
          data: [
            {
              id: url.searchParams.get('cursor') === 'next-doc-cursor' ? 'doc-id-2' : 'doc-id-1',
              document_type: 'wiki',
              title: 'Doc',
              content: null,
              created_at: '2026-01-01T00:00:00.000Z',
              updated_at: '2026-01-01T00:00:00.000Z',
            },
          ],
          next_cursor: url.searchParams.has('cursor') ? null : 'next-doc-cursor',
        });
      }

      if (url.pathname === '/api/v1/issues') {
        return jsonResponse({
          data: [shipIssue({ id: url.searchParams.get('cursor') === 'next-issue-cursor' ? 'issue-id-2' : 'issue-id-1' })],
          next_cursor: url.searchParams.has('cursor') ? null : 'next-issue-cursor',
        });
      }

      return jsonResponse({
        data: [shipSprint({ id: url.searchParams.get('cursor') === 'next-sprint-cursor' ? 'sprint-id-2' : 'sprint-id-1' })],
        next_cursor: url.searchParams.has('cursor') ? null : 'next-sprint-cursor',
      });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const documents: Array<{ id: string }> = [];
    for await (const document of client.documents.iterate({ limit: 1 })) {
      documents.push(document);
    }

    const issues: Array<{ id: string }> = [];
    for await (const issue of client.issues.iterate({ limit: 1, state: 'todo' })) {
      issues.push(issue);
    }

    const sprints: Array<{ id: string }> = [];
    for await (const sprint of client.sprints.iterate({ limit: 1, status: 'planning' })) {
      sprints.push(sprint);
    }

    expect(documents.map((document) => document.id)).toEqual(['doc-id-1', 'doc-id-2']);
    expect(issues.map((issue) => issue.id)).toEqual(['issue-id-1', 'issue-id-2']);
    expect(sprints.map((sprint) => sprint.id)).toEqual(['sprint-id-1', 'sprint-id-2']);
    expect(fetchMock.mock.calls.map(([url]) => [
      (url as URL).pathname,
      (url as URL).searchParams.get('cursor'),
    ])).toEqual([
      ['/api/v1/documents', null],
      ['/api/v1/documents', 'next-doc-cursor'],
      ['/api/v1/issues', null],
      ['/api/v1/issues', 'next-issue-cursor'],
      ['/api/v1/sprints', null],
      ['/api/v1/sprints', 'next-sprint-cursor'],
    ]);
  });

  it('sends webhook management requests through the public API', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/api/v1/webhooks/deliveries/delivery-id/replay') {
        return jsonResponse(webhookDelivery({ status: 'success', attempt_number: 2 }));
      }
      if (url.pathname === '/api/v1/webhooks/deliveries') {
        return jsonResponse({ data: [webhookDelivery()], next_cursor: 'next-delivery-cursor' });
      }
      if (url.pathname === '/api/v1/webhooks/subscription-id/rotate') {
        return jsonResponse(webhookSubscription({ signing_secret: 'whsec_rotated' }));
      }
      if (url.pathname === '/api/v1/webhooks/subscription-id' && init?.method === 'PATCH') {
        return jsonResponse(webhookSubscription({ active: false }));
      }
      if (url.pathname === '/api/v1/webhooks/subscription-id' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/api/v1/webhooks' && init?.method === 'POST') {
        return jsonResponse(webhookSubscription({ signing_secret: 'whsec_created' }), { status: 201 });
      }
      return jsonResponse({ data: [webhookSubscription()], next_cursor: 'next-webhook-cursor' });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.webhooks.create({
      target_url: 'https://hooks.example.com/ship',
      event_types: [...SUPPORTED_WEBHOOK_EVENT_TYPES],
    })).resolves.toMatchObject({ signing_secret: 'whsec_created' });
    await expect(client.webhooks.list({ limit: 10, cursor: 'webhook-cursor/value' })).resolves.toMatchObject({
      data: [{ id: 'subscription-id' }],
      next_cursor: 'next-webhook-cursor',
    });
    await expect(client.webhooks.listDeliveries({
      limit: 25,
      cursor: 'delivery-cursor/value',
      status: ['failed', 'dlq'],
      event_type: ['document.created', 'issue.assigned'],
      created_after: '2026-01-01T00:00:00.000Z',
      created_before: '2026-01-31T23:59:59.999Z',
    })).resolves.toMatchObject({
      data: [{ id: 'delivery-id' }],
      next_cursor: 'next-delivery-cursor',
    });
    await expect(client.webhooks.rotate('subscription-id')).resolves.toMatchObject({
      signing_secret: 'whsec_rotated',
    });
    await expect(client.webhooks.update('subscription-id', {
      target_url: 'https://hooks.example.com/updated',
      event_types: ['issue.assigned'],
      active: false,
    })).resolves.toMatchObject({ active: false });
    await expect(client.webhooks.deactivate('subscription-id')).resolves.toMatchObject({ active: false });
    await expect(client.webhooks.reactivate('subscription-id')).resolves.toMatchObject({ active: false });
    await expect(client.webhooks.delete('subscription-id')).resolves.toBeUndefined();
    await expect(client.webhooks.replayDelivery('delivery-id')).resolves.toMatchObject({
      status: 'success',
      attempt_number: 2,
    });

    const deliveryListUrl = fetchMock.mock.calls[2]?.[0] as URL;
    expect(deliveryListUrl.pathname).toBe('/api/v1/webhooks/deliveries');
    expect(deliveryListUrl.searchParams.get('limit')).toBe('25');
    expect(deliveryListUrl.searchParams.get('cursor')).toBe('delivery-cursor/value');
    expect(deliveryListUrl.searchParams.getAll('status')).toEqual(['failed', 'dlq']);
    expect(deliveryListUrl.searchParams.getAll('event_type')).toEqual(['document.created', 'issue.assigned']);
    expect(deliveryListUrl.searchParams.get('created_after')).toBe('2026-01-01T00:00:00.000Z');
    expect(deliveryListUrl.searchParams.get('created_before')).toBe('2026-01-31T23:59:59.999Z');
    const webhookListUrl = fetchMock.mock.calls[1]?.[0] as URL;
    expect(webhookListUrl.pathname).toBe('/api/v1/webhooks');
    expect(webhookListUrl.searchParams.get('limit')).toBe('10');
    expect(webhookListUrl.searchParams.get('cursor')).toBe('webhook-cursor/value');
    expect(fetchMock.mock.calls.map(([url, init]) => [
      (url as URL).pathname,
      init?.method,
    ])).toEqual([
      ['/api/v1/webhooks', 'POST'],
      ['/api/v1/webhooks', 'GET'],
      ['/api/v1/webhooks/deliveries', 'GET'],
      ['/api/v1/webhooks/subscription-id/rotate', 'POST'],
      ['/api/v1/webhooks/subscription-id', 'PATCH'],
      ['/api/v1/webhooks/subscription-id', 'PATCH'],
      ['/api/v1/webhooks/subscription-id', 'PATCH'],
      ['/api/v1/webhooks/subscription-id', 'DELETE'],
      ['/api/v1/webhooks/deliveries/delivery-id/replay', 'POST'],
    ]);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({
      target_url: 'https://hooks.example.com/ship',
      event_types: SUPPORTED_WEBHOOK_EVENT_TYPES,
    }));
    expect(fetchMock.mock.calls[4]?.[1]?.body).toBe(JSON.stringify({
      target_url: 'https://hooks.example.com/updated',
      event_types: ['issue.assigned'],
      active: false,
    }));
    expect(fetchMock.mock.calls[5]?.[1]?.body).toBe(JSON.stringify({ active: false }));
    expect(fetchMock.mock.calls[6]?.[1]?.body).toBe(JSON.stringify({ active: true }));
  });

  it('iterates webhook subscription pages until the cursor is exhausted', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));

      if (url.searchParams.get('cursor') === 'next-subscription-cursor') {
        return jsonResponse({
          data: [webhookSubscription({ id: 'subscription-id-2' })],
          next_cursor: null,
        });
      }

      return jsonResponse({
        data: [webhookSubscription({ id: 'subscription-id-1' })],
        next_cursor: 'next-subscription-cursor',
      });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const subscriptions: Array<{ id: string }> = [];
    for await (const subscription of client.webhooks.iterate({ limit: 1 })) {
      subscriptions.push(subscription);
    }

    expect(subscriptions.map((subscription) => subscription.id)).toEqual([
      'subscription-id-1',
      'subscription-id-2',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = fetchMock.mock.calls[0]?.[0] as URL;
    const secondUrl = fetchMock.mock.calls[1]?.[0] as URL;
    expect(firstUrl.pathname).toBe('/api/v1/webhooks');
    expect(firstUrl.searchParams.get('limit')).toBe('1');
    expect(firstUrl.searchParams.has('cursor')).toBe(false);
    expect(secondUrl.pathname).toBe('/api/v1/webhooks');
    expect(secondUrl.searchParams.get('limit')).toBe('1');
    expect(secondUrl.searchParams.get('cursor')).toBe('next-subscription-cursor');
  });

  it('iterates webhook delivery pages until the cursor is exhausted', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));

      if (url.searchParams.get('cursor') === 'next-delivery-cursor') {
        return jsonResponse({
          data: [webhookDelivery({ id: 'delivery-id-2' })],
          next_cursor: null,
        });
      }

      return jsonResponse({
        data: [webhookDelivery({ id: 'delivery-id-1' })],
        next_cursor: 'next-delivery-cursor',
      });
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    const deliveries: Array<{ id: string }> = [];
    for await (const delivery of client.webhooks.iterateDeliveries({ limit: 1 })) {
      deliveries.push(delivery);
    }

    expect(deliveries.map((delivery) => delivery.id)).toEqual([
      'delivery-id-1',
      'delivery-id-2',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = fetchMock.mock.calls[0]?.[0] as URL;
    const secondUrl = fetchMock.mock.calls[1]?.[0] as URL;
    expect(firstUrl.pathname).toBe('/api/v1/webhooks/deliveries');
    expect(firstUrl.searchParams.get('limit')).toBe('1');
    expect(firstUrl.searchParams.has('cursor')).toBe(false);
    expect(secondUrl.pathname).toBe('/api/v1/webhooks/deliveries');
    expect(secondUrl.searchParams.get('limit')).toBe('1');
    expect(secondUrl.searchParams.get('cursor')).toBe('next-delivery-cursor');
  });

  it.each([
    {
      code: 'forbidden',
      status: 403,
      kind: 'auth',
      errorClass: ShipAuthError,
      details: { required_scope: 'documents:read' },
    },
    {
      code: 'not_found',
      status: 404,
      kind: 'not_found',
      errorClass: ShipNotFoundError,
      details: { resource: 'document' },
    },
    {
      code: 'validation_failed',
      status: 400,
      kind: 'validation',
      errorClass: ShipValidationError,
      details: { field: 'title' },
    },
    {
      code: 'server_error',
      status: 500,
      kind: 'server',
      errorClass: ShipServerError,
      details: { request_id: 'upstream' },
    },
  ] as const)('maps $code ApiError responses to $kind SDK errors', async ({
    code,
    status,
    kind,
    errorClass,
    details,
  }) => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code,
      message: `SDK ${kind} error`,
      details,
      request_id: `req_sdk_${kind}`,
    }, { status }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.documents.list()).rejects.toMatchObject({
      kind,
      code,
      status,
      details,
      requestId: `req_sdk_${kind}`,
    });

    await client.documents.list().catch((error: unknown) => {
      expect(error).toBeInstanceOf(errorClass);
      expect(error).toBeInstanceOf(ShipApiError);
    });
  });

  it('exposes retry metadata on rate-limit SDK errors', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 'rate_limited',
      message: 'Too many requests. Please slow down.',
      details: {},
      request_id: 'req_sdk_rate_limit',
    }, {
      status: 429,
      headers: { 'Retry-After': '17' },
    }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.me()).rejects.toMatchObject({
      kind: 'rate_limit',
      code: 'rate_limited',
      status: 429,
      retryAfter: '17',
      retryAfterSeconds: 17,
      requestId: 'req_sdk_rate_limit',
    });

    await client.me().catch((error: unknown) => {
      expect(error).toBeInstanceOf(ShipRateLimitError);
      expect(error).toBeInstanceOf(ShipApiError);
    });
  });

  it('keeps non-ApiError responses distinguishable', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: 'legacy shape' }, { status: 500 }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.me()).rejects.toBeInstanceOf(ShipHttpError);
    await expect(client.me()).rejects.toMatchObject({
      kind: 'server',
      status: 500,
      body: { error: 'legacy shape' },
    });
  });

  it('preserves network failure behavior', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('offline');
    });
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.me()).rejects.toBeInstanceOf(ShipNetworkError);
    await expect(client.me()).rejects.toMatchObject({
      kind: 'network',
      message: 'Ship API request failed',
    });
  });

  it('polls device login, honors slow_down interval, and stores the token', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/oauth/device/code') {
        return jsonResponse({
          device_code: 'pf_dc_test',
          user_code: 'ABCD-EFGH',
          verification_uri: 'https://ship.example.com/oauth/device/verify',
          verification_uri_complete: 'https://ship.example.com/oauth/device/verify?user_code=ABCD-EFGH',
          expires_in: 60,
          interval: 1,
        });
      }

      if (url.pathname === '/oauth/token' && fetchMock.mock.calls.length === 2) {
        return jsonResponse({
          error: 'authorization_pending',
          error_description: 'Device authorization is pending',
          interval: 1,
        }, { status: 400 });
      }

      if (url.pathname === '/oauth/token' && fetchMock.mock.calls.length === 3) {
        return jsonResponse({
          error: 'slow_down',
          error_description: 'Polling interval is too fast',
          interval: 6,
        }, { status: 400 });
      }

      if (url.pathname === '/api/v1/me') {
        return jsonResponse({
          app: { id: 'app-id', clientId: 'ship_oac_cli', name: 'CLI app' },
          user: { id: 'user-id', email: 'cli@example.com', name: 'CLI User' },
          workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
          scopes: ['documents:read'],
          token_id: 'token-id',
          request_id: 'req_sdk_device_login',
        });
      }

      return jsonResponse({
        access_token: 'pf_at_device',
        token_type: 'Bearer',
        expires_in: 900,
        scope: 'documents:read',
        refresh_token: 'pf_rt_device',
        refresh_token_expires_in: 2592000,
        token_id: 'token-id',
      });
    });
    const saved: unknown[] = [];
    const sleeps: number[] = [];

    const client = await ShipClient.deviceLogin({
      baseUrl: 'https://ship.example.com',
      clientId: 'ship_oac_cli',
      scope: ['documents:read'],
      fetch: fetchMock as unknown as typeof fetch,
      tokenStore: {
        async save(tokens) {
          saved.push(tokens);
        },
      },
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    expect(sleeps).toEqual([1000, 1000, 6000]);
    expect(saved).toMatchObject([
      {
        accessToken: 'pf_at_device',
        refreshToken: 'pf_rt_device',
        clientId: 'ship_oac_cli',
        tokenType: 'Bearer',
        scope: ['documents:read'],
        tokenId: 'token-id',
      },
    ]);
    await expect(client.me()).resolves.toMatchObject({
      user: { email: 'cli@example.com' },
    });
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
      headers: {
        Authorization: 'Bearer pf_at_device',
      },
    });
  });

  it('builds an authorization-code PKCE URL and exchanges the callback code', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/oauth/token') {
        return jsonResponse({
          access_token: 'pf_at_auth_code',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'documents:read issues:read',
          refresh_token: 'pf_rt_auth_code',
          refresh_token_expires_in: 2592000,
          token_id: 'auth-code-token-id',
        });
      }

      return jsonResponse({
        app: { id: 'app-id', clientId: 'ship_oac_web', name: 'Web app' },
        user: { id: 'user-id', email: 'web@example.com', name: 'Web User' },
        workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
        scopes: ['documents:read', 'issues:read'],
        token_id: 'auth-code-token-id',
        request_id: 'req_sdk_auth_code',
      });
    });
    const tokenStore = new MemoryTokenStore();

    const flow = await ShipClient.authorizationCodeFlow({
      baseUrl: 'https://ship.example.com',
      clientId: 'ship_oac_web',
      redirectUri: 'https://app.example.com/callback',
      scope: ['documents:read', 'issues:read'],
      state: 'state-test',
      codeVerifier: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI',
      fetch: fetchMock as unknown as typeof fetch,
      tokenStore,
    });

    const authorizeUrl = new URL(flow.authorizationUrl);
    expect(authorizeUrl.pathname).toBe('/oauth/authorize');
    expect(authorizeUrl.searchParams.get('response_type')).toBe('code');
    expect(authorizeUrl.searchParams.get('client_id')).toBe('ship_oac_web');
    expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('https://app.example.com/callback');
    expect(authorizeUrl.searchParams.get('scope')).toBe('documents:read issues:read');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('state')).toBe('state-test');
    expect(flow.codeChallengeMethod).toBe('S256');
    expect(flow.codeVerifier).toBe('abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI');

    const client = await flow.exchange('callback-code');

    const tokenRequestBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect([...tokenRequestBody.entries()]).toEqual([
      ['grant_type', 'authorization_code'],
      ['code', 'callback-code'],
      ['redirect_uri', 'https://app.example.com/callback'],
      ['client_id', 'ship_oac_web'],
      ['code_verifier', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI'],
    ]);
    await expect(tokenStore.load()).resolves.toMatchObject({
      accessToken: 'pf_at_auth_code',
      refreshToken: 'pf_rt_auth_code',
      clientId: 'ship_oac_web',
      tokenType: 'Bearer',
      scope: ['documents:read', 'issues:read'],
      tokenId: 'auth-code-token-id',
    });
    await expect(client.me()).resolves.toMatchObject({
      request_id: 'req_sdk_auth_code',
    });
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
      headers: {
        Authorization: 'Bearer pf_at_auth_code',
      },
    });
  });

  it('sends client_secret when exchanging a confidential authorization-code callback', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      access_token: 'pf_at_confidential_auth_code',
      token_type: 'Bearer',
      expires_in: 900,
      scope: 'documents:read',
      refresh_token: 'pf_rt_confidential_auth_code',
      refresh_token_expires_in: 2592000,
      token_id: 'confidential-auth-code-token-id',
    }));

    const flow = await ShipClient.authorizationCodeFlow({
      baseUrl: 'https://ship.example.com',
      clientId: 'ship_oac_web',
      clientSecret: 'ship_oas_web_secret',
      redirectUri: 'https://app.example.com/callback',
      codeVerifier: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI',
      fetch: fetchMock as unknown as typeof fetch,
      tokenStore: new MemoryTokenStore(),
    });

    await flow.exchange('callback-code');

    const tokenRequestBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect([...tokenRequestBody.entries()]).toEqual([
      ['grant_type', 'authorization_code'],
      ['code', 'callback-code'],
      ['redirect_uri', 'https://app.example.com/callback'],
      ['client_id', 'ship_oac_web'],
      ['code_verifier', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI'],
      ['client_secret', 'ship_oas_web_secret'],
    ]);
  });

  it('refreshes an expired stored public-client token without a client secret', async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/oauth/token') {
        return jsonResponse({
          access_token: 'pf_at_refreshed',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'documents:read',
          refresh_token: 'pf_rt_rotated',
          refresh_token_expires_in: 2592000,
          token_id: 'refreshed-token-id',
        });
      }

      return jsonResponse({
        app: { id: 'app-id', clientId: 'ship_oac_cli', name: 'CLI app' },
        user: { id: 'user-id', email: 'cli@example.com', name: 'CLI User' },
        workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
        scopes: ['documents:read'],
        token_id: 'refreshed-token-id',
        request_id: 'req_sdk_refreshed',
      });
    });
    const saved: unknown[] = [];

    const client = await ShipClient.fromTokenStore({
      baseUrl: 'https://ship.example.com',
      fetch: fetchMock as unknown as typeof fetch,
      tokenStore: {
        async load() {
          return {
            accessToken: 'pf_at_expired',
            refreshToken: 'pf_rt_stored',
            clientId: 'ship_oac_cli',
            tokenType: 'Bearer',
            expiresAt: new Date(Date.now() - 1000).toISOString(),
            scope: ['documents:read'],
            tokenId: 'expired-token-id',
          };
        },
        async save(tokens) {
          saved.push(tokens);
        },
      },
    });

    const tokenRequestBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect([...tokenRequestBody.entries()]).toEqual([
      ['grant_type', 'refresh_token'],
      ['refresh_token', 'pf_rt_stored'],
      ['client_id', 'ship_oac_cli'],
    ]);
    expect(saved).toMatchObject([
      {
        accessToken: 'pf_at_refreshed',
        refreshToken: 'pf_rt_rotated',
        clientId: 'ship_oac_cli',
        tokenType: 'Bearer',
        scope: ['documents:read'],
        tokenId: 'refreshed-token-id',
      },
    ]);
    await expect(client.me()).resolves.toMatchObject({
      request_id: 'req_sdk_refreshed',
    });
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({
      headers: {
        Authorization: 'Bearer pf_at_refreshed',
      },
    });
  });

  it('sends client_secret when refreshing an expired confidential-client token', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      access_token: 'pf_at_confidential_refreshed',
      token_type: 'Bearer',
      expires_in: 900,
      scope: 'documents:read',
      refresh_token: 'pf_rt_confidential_rotated',
      refresh_token_expires_in: 2592000,
      token_id: 'confidential-refreshed-token-id',
    }));

    await ShipClient.fromTokenStore({
      baseUrl: 'https://ship.example.com',
      clientSecret: 'ship_oas_web_secret',
      fetch: fetchMock as unknown as typeof fetch,
      tokenStore: {
        async load() {
          return {
            accessToken: 'pf_at_expired',
            refreshToken: 'pf_rt_stored',
            clientId: 'ship_oac_web',
            tokenType: 'Bearer',
            expiresAt: new Date(Date.now() - 1000).toISOString(),
            scope: ['documents:read'],
            tokenId: 'expired-token-id',
          };
        },
        async save() {},
      },
    });

    const tokenRequestBody = fetchMock.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect([...tokenRequestBody.entries()]).toEqual([
      ['grant_type', 'refresh_token'],
      ['refresh_token', 'pf_rt_stored'],
      ['client_id', 'ship_oac_web'],
      ['client_secret', 'ship_oas_web_secret'],
    ]);
  });

  it('provides memory, browser localStorage, and file token stores', async () => {
    const tokens = {
      accessToken: 'pf_at_store',
      refreshToken: 'pf_rt_store',
      clientId: 'ship_oac_store',
      tokenType: 'Bearer' as const,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
      scope: ['documents:read'],
      tokenId: 'store-token-id',
    };

    const memoryStore = new MemoryTokenStore();
    await memoryStore.save(tokens);
    await expect(memoryStore.load()).resolves.toEqual(tokens);
    await memoryStore.clear();
    await expect(memoryStore.load()).resolves.toBeNull();

    const storage = new Map<string, string>();
    const browserStore = new BrowserLocalStorageTokenStore('ship.test.tokens', {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => {
        storage.set(key, value);
      },
      removeItem: (key) => {
        storage.delete(key);
      },
    });
    await browserStore.save(tokens);
    await expect(browserStore.load()).resolves.toEqual(tokens);
    await browserStore.clear();
    await expect(browserStore.load()).resolves.toBeNull();

    const tempDir = await mkdtemp(join(tmpdir(), 'ship-sdk-token-store-'));
    const filePath = join(tempDir, 'tokens.json');
    try {
      await writeFile(filePath, '{}\n', { mode: 0o644 });
      await chmod(filePath, 0o644);

      const fileStore = new FileTokenStore(filePath);
      await fileStore.save(tokens);
      expect(JSON.parse(await readFile(filePath, 'utf8'))).toEqual(tokens);
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      await expect(fileStore.load()).resolves.toEqual(tokens);
      await fileStore.clear();
      await expect(fileStore.load()).resolves.toBeNull();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
}

function webhookSubscription(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'subscription-id',
    target_url: 'https://hooks.example.com/ship',
    event_types: ['document.created'],
    active: true,
    signing_secret_fingerprint: 'fp_123',
    signing_secret_version: 1,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function shipIssue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'issue-id',
    title: 'Issue',
    state: 'todo',
    priority: 'medium',
    assignee_id: null,
    estimate: null,
    source: 'external',
    ticket_number: 1,
    display_id: '#1',
    content: null,
    belongs_to: [],
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    cancelled_at: null,
    reopened_at: null,
    ...overrides,
  };
}

function shipSprint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'sprint-id',
    title: 'Sprint',
    sprint_number: 1,
    status: 'planning',
    owner_id: null,
    program_id: null,
    issue_count: 0,
    completed_count: 0,
    started_count: 0,
    planned_issue_ids: null,
    snapshot_taken_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    ...overrides,
  };
}

function webhookDelivery(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'delivery-id',
    webhook_subscription_id: 'subscription-id',
    webhook_event_id: 'event-id',
    platform_event_id: '00000000-0000-4000-8000-000000000001',
    idempotency_key: 'document.created:00000000-0000-4000-8000-000000000001',
    event_type: 'document.created',
    signing_secret_version: 1,
    attempt_number: 1,
    status: 'failed',
    request_url: 'https://hooks.example.com/ship',
    response_status: 500,
    response_excerpt: 'retry me',
    error_message: null,
    latency_ms: 12,
    attempted_at: '2026-01-01T00:00:00.000Z',
    next_attempt_at: '2026-01-01T00:05:00.000Z',
    completed_at: null,
    attempts: [
      {
        id: 'attempt-id',
        attempt_number: 1,
        status: 'failed',
        request_url: 'https://hooks.example.com/ship',
        response_status: 500,
        response_excerpt: 'retry me',
        error_message: null,
        latency_ms: 12,
        attempted_at: '2026-01-01T00:00:00.000Z',
        completed_at: '2026-01-01T00:00:00.012Z',
      },
    ],
    ...overrides,
  };
}
