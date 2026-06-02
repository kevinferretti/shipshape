import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../runCli.js';
import type { ShipTokenSet } from '@ship/sdk';

describe('ship docs', () => {
  const originalFetch = globalThis.fetch;
  const originalTokenStorePath = process.env.SHIP_TOKEN_STORE_PATH;
  const originalBaseUrl = process.env.SHIP_BASE_URL;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    restoreEnv('SHIP_TOKEN_STORE_PATH', originalTokenStorePath);
    restoreEnv('SHIP_BASE_URL', originalBaseUrl);
    vi.restoreAllMocks();
  });

  it('lists documents through the SDK-backed public API client', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async () => jsonResponse({
      data: [
        documentDto({ id: 'doc-1', title: 'First CLI doc' }),
        documentDto({ id: 'doc-2', title: 'Second CLI doc' }),
      ],
      next_cursor: 'next-page',
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'docs',
        'ls',
        '--base-url',
        'https://ship.example.com',
        '--limit',
        '2',
        '--cursor',
        'cursor-1',
      ]);

      const url = fetchMock.mock.calls[0]?.[0] as URL;
      expect(url.toString()).toBe('https://ship.example.com/api/v1/documents?limit=2&cursor=cursor-1');
      expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
        method: 'GET',
        headers: {
          Authorization: 'Bearer pf_at_cli_docs',
        },
      });
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual({
        data: [
          documentDto({ id: 'doc-1', title: 'First CLI doc' }),
          documentDto({ id: 'doc-2', title: 'Second CLI doc' }),
        ],
        next_cursor: 'next-page',
      });
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('gets a document through the SDK-backed public API client', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    process.env.SHIP_BASE_URL = 'https://ship.example.com';
    const fetchMock = vi.fn(async () => jsonResponse(documentDto({ id: 'doc/with spaces', title: 'Fetched' })));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli(['docs', 'get', 'doc/with spaces']);

      const url = fetchMock.mock.calls[0]?.[0] as URL;
      expect(url.toString()).toBe('https://ship.example.com/api/v1/documents/doc%2Fwith%20spaces');
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(
        documentDto({ id: 'doc/with spaces', title: 'Fetched' }),
      );
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('creates a public document through the SDK-backed public API client', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async () => jsonResponse(documentDto({ id: 'created-doc', title: 'CLI created' }), {
      status: 201,
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'docs',
        'create',
        '--base-url',
        'https://ship.example.com',
        '--title',
        'CLI created',
      ]);

      expect(fetchMock).toHaveBeenCalledWith(new URL('https://ship.example.com/api/v1/documents'), {
        method: 'POST',
        headers: {
          Authorization: 'Bearer pf_at_cli_docs',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'CLI created' }),
      });
      expect(JSON.parse(consoleLog.mock.calls[0]?.[0] as string)).toEqual(
        documentDto({ id: 'created-doc', title: 'CLI created' }),
      );
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });

  it('reports missing stored auth clearly', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'ship-cli-docs-missing-'));
    process.env.SHIP_TOKEN_STORE_PATH = join(tempDir, 'tokens.json');

    try {
      await expect(runCli(['docs', 'ls'])).rejects.toThrow('No Ship auth token found. Run `ship login` first.');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('maps expired auth from SDK typed API errors', async () => {
    const tokenPath = await writeToken();
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async () => jsonResponse({
      code: 'token_expired',
      message: 'Access token has expired',
      details: {},
      request_id: 'req_cli_token_expired',
    }, { status: 401 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      await expect(runCli(['docs', 'ls'])).rejects.toThrow(
        'Authentication failed: Access token has expired. Run `ship login` to refresh access. (request_id: req_cli_token_expired)',
      );
    } finally {
      await rm(join(tokenPath, '..'), { recursive: true, force: true });
    }
  });
});

async function writeToken(): Promise<string> {
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-cli-docs-'));
  const tokenPath = join(tempDir, 'tokens.json');
  const tokens: ShipTokenSet = {
    accessToken: 'pf_at_cli_docs',
    tokenType: 'Bearer',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    scope: ['documents:read', 'documents:write'],
  };
  await writeFile(tokenPath, JSON.stringify(tokens), 'utf8');
  return tokenPath;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function documentDto(overrides: { id: string; title: string }) {
  return {
    id: overrides.id,
    document_type: 'wiki',
    title: overrides.title,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  };
}

function jsonResponse(body: unknown, init: { status?: number } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}
