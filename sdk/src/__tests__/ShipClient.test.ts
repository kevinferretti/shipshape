import { describe, expect, it, vi } from 'vitest';
import { ShipClient, ShipApiError, ShipHttpError } from '../index.js';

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

  it('maps public ApiError responses to typed SDK errors', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 'forbidden',
      message: 'Missing required scope: documents:read',
      details: { required_scope: 'documents:read' },
      request_id: 'req_sdk_forbidden',
    }, { status: 403 }));
    const client = new ShipClient({
      baseUrl: 'https://ship.example.com',
      token: 'pf_at_test',
      fetch: fetchMock as unknown as typeof fetch,
    });

    await expect(client.documents.list()).rejects.toMatchObject({
      kind: 'api_error',
      code: 'forbidden',
      status: 403,
      details: { required_scope: 'documents:read' },
      requestId: 'req_sdk_forbidden',
    });

    await client.documents.list().catch((error: unknown) => {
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
  });
});

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}
