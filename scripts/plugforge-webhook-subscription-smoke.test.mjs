import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('creates and deletes a webhook subscription without recording secrets', async (t) => {
  const calls = [];
  const server = await startMockShip(t, { calls });
  if (!server) return;
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-webhook-smoke-'));
  const outputPath = join(tempDir, 'evidence.json');

  try {
    const result = await runSmoke({
      SHIP_URL: server.url,
      SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN: 'token-secret-value',
      SHIP_WEBHOOK_SMOKE_TARGET_URL: 'https://example.com/smoke',
      SHIP_WEBHOOK_SMOKE_OUTPUT_PATH: outputPath,
    });

    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(calls.map((call) => call.method), ['POST', 'DELETE']);
    assert.equal(calls[0].authorization, 'Bearer token-secret-value');

    const evidenceText = await readFile(outputPath, 'utf8');
    assert.doesNotMatch(evidenceText, /token-secret-value/);
    assert.doesNotMatch(evidenceText, /whsec_live_secret/);

    const evidence = JSON.parse(evidenceText);
    assert.equal(evidence.result, 'pass');
    assert.equal(evidence.checks[0].details.subscription.signing_secret_returned_once, true);
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('fails closed when a token is required but missing', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-webhook-smoke-'));
  const outputPath = join(tempDir, 'evidence.json');

  try {
    const result = await runSmoke({
      SHIP_URL: 'http://127.0.0.1:9',
      SHIP_WEBHOOK_SMOKE_REQUIRED: 'true',
      SHIP_WEBHOOK_SMOKE_OUTPUT_PATH: outputPath,
    });

    assert.notEqual(result.code, 0);
    const evidence = JSON.parse(await readFile(outputPath, 'utf8'));
    assert.equal(evidence.result, 'fail');
    assert.equal(evidence.reason, 'missing SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN');
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('records webhook create failures without leaking tokens', async (t) => {
  const server = await startMockShip(t, { createStatus: 500 });
  if (!server) return;
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-webhook-smoke-'));
  const outputPath = join(tempDir, 'evidence.json');

  try {
    const result = await runSmoke({
      SHIP_URL: server.url,
      SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN: 'token-secret-value',
      SHIP_WEBHOOK_SMOKE_OUTPUT_PATH: outputPath,
    });

    assert.notEqual(result.code, 0);
    const evidenceText = await readFile(outputPath, 'utf8');
    assert.doesNotMatch(evidenceText, /token-secret-value/);

    const evidence = JSON.parse(evidenceText);
    assert.equal(evidence.result, 'fail');
    assert.equal(evidence.checks[0].details.status, 500);
    assert.equal(evidence.checks[1].details.status, null);
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function startMockShip(t, options = {}) {
  const calls = options.calls ?? [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/api/v1/webhooks' && req.method === 'POST') {
      calls.push({
        method: req.method,
        authorization: req.headers.authorization,
      });
      if (options.createStatus) {
        sendJson(res, options.createStatus, {
          code: 'server_error',
          message: 'Internal server error',
          request_id: 'req_smoke_failure',
        });
        return;
      }
      sendJson(res, 201, {
        id: '11111111-1111-4111-8111-111111111111',
        target_url: 'https://example.com/smoke',
        event_types: ['document.created'],
        active: true,
        signing_secret: 'whsec_live_secret',
        signing_secret_fingerprint: 'fingerprint',
        signing_secret_version: 1,
        created_at: '2026-06-07T00:00:00.000Z',
        updated_at: '2026-06-07T00:00:00.000Z',
      });
      return;
    }

    if (url.pathname === '/api/v1/webhooks/11111111-1111-4111-8111-111111111111' && req.method === 'DELETE') {
      calls.push({
        method: req.method,
        authorization: req.headers.authorization,
      });
      res.writeHead(204);
      res.end();
      return;
    }

    sendJson(res, 404, { code: 'not_found' });
  });

  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  }).catch((error) => {
    if (error?.code === 'EPERM') {
      t.skip('local HTTP server binding is blocked in this sandbox');
      return null;
    }
    throw error;
  });

  if (!server.listening) return null;
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function runSmoke(env) {
  await mkdir(join(fileURLToPath(new URL('..', import.meta.url)), 'artifacts'), { recursive: true });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/plugforge-webhook-subscription-smoke.mjs'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}
