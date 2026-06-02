import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../runCli.js';

describe('ship login', () => {
  const originalFetch = globalThis.fetch;
  const originalTokenStorePath = process.env.SHIP_TOKEN_STORE_PATH;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalTokenStorePath === undefined) {
      delete process.env.SHIP_TOKEN_STORE_PATH;
    } else {
      process.env.SHIP_TOKEN_STORE_PATH = originalTokenStorePath;
    }
    vi.restoreAllMocks();
  });

  it('completes device login and stores the resulting token', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'ship-cli-login-'));
    const tokenPath = join(tempDir, 'tokens.json');
    process.env.SHIP_TOKEN_STORE_PATH = tokenPath;
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = input instanceof URL ? input : new URL(String(input));
      if (url.pathname === '/oauth/device/code') {
        return jsonResponse({
          device_code: 'pf_dc_cli',
          user_code: 'WXYZ-2345',
          verification_uri: 'https://ship.example.com/oauth/device/verify',
          verification_uri_complete: 'https://ship.example.com/oauth/device/verify?user_code=WXYZ-2345',
          expires_in: 60,
          interval: 0,
        });
      }

      if (url.pathname === '/oauth/token') {
        return jsonResponse({
          access_token: 'pf_at_cli',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'documents:read',
          refresh_token: 'pf_rt_cli',
          refresh_token_expires_in: 2592000,
          token_id: 'cli-token-id',
        });
      }

      return jsonResponse({
        app: { id: 'app-id', clientId: 'ship_oac_cli', name: 'CLI app' },
        user: { id: 'user-id', email: 'cli@example.com', name: 'CLI User' },
        workspace: { id: 'workspace-id', name: 'Workspace', role: 'admin' },
        scopes: ['documents:read'],
        token_id: 'cli-token-id',
        request_id: 'req_cli_login',
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await runCli([
        'login',
        '--base-url',
        'https://ship.example.com',
        '--client-id',
        'ship_oac_cli',
        '--scope',
        'documents:read',
      ]);

      const stored = JSON.parse(await readFile(tokenPath, 'utf8')) as { accessToken: string; clientId: string };
      expect(stored.accessToken).toBe('pf_at_cli');
      expect(stored.clientId).toBe('ship_oac_cli');
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('WXYZ-2345'));
      expect(consoleLog).toHaveBeenCalledWith('Logged in as cli@example.com');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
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
