import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('collects public deployment evidence without secrets', async (t) => {
  const server = await startMockShip(t);
  if (!server) {
    return;
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-live-evidence-'));

  try {
    const result = await runEvidence({
      SHIP_URL: server.url,
      SHIP_EXPECTED_COMMIT: 'test-sha',
      SHIP_EVIDENCE_OUTPUT_DIR: tempDir,
    }, ['--public-only']);

    assert.equal(result.code, 0, result.stderr);

    const evidence = JSON.parse(await readFile(join(tempDir, 'plugforge-live-evidence.json'), 'utf8'));
    assert.equal(evidence.result, 'pass');
    assert.equal(evidence.expected_commit, 'test-sha');
    assert.equal(evidence.checks.find((check) => check.name === 'public_openapi')?.result, 'pass');
    assert.equal(evidence.checks.find((check) => check.name === 'bundle_size')?.result, 'pass');

    const openApi = JSON.parse(await readFile(join(tempDir, 'plugforge-public-openapi.json'), 'utf8'));
    assert.equal(openApi.openapi, '3.1.0');
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('rejects grader summaries that contain raw client secrets', async (t) => {
  const server = await startMockShip(t);
  if (!server) {
    return;
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-live-evidence-'));
  const unsafeSummaryPath = join(tempDir, 'unsafe-grader-summary.json');

  try {
    await writeFile(unsafeSummaryPath, JSON.stringify({
      client_id: 'ship_oac_test',
      client_secret: 'do-not-record',
      requested_scopes: ['documents:read'],
    }));

    const result = await runEvidence({
      SHIP_URL: server.url,
      SHIP_EXPECTED_COMMIT: 'test-sha',
      SHIP_EVIDENCE_OUTPUT_DIR: tempDir,
      SHIP_GRADER_OAUTH_ACCESS_TOKEN: 'token',
      SHIP_GRADER_OAUTH_SAFE_SUMMARY_PATH: unsafeSummaryPath,
    });

    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /must not point at raw credential JSON/);

    const evidence = JSON.parse(await readFile(join(tempDir, 'plugforge-live-evidence.json'), 'utf8'));
    assert.equal(evidence.result, 'fail');
    assert.doesNotMatch(JSON.stringify(evidence), /do-not-record/);
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function startMockShip(t) {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (url.pathname === '/health') {
      sendJson(res, 200, { ok: true, commit: 'test-sha' });
      return;
    }

    if (url.pathname === '/api/v1/openapi.json') {
      sendJson(res, 200, {
        openapi: '3.1.0',
        paths: {
          '/openapi.json': {},
          '/me': {},
          '/documents': {},
          '/documents/{id}': {},
        },
      });
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><link href="/assets/index.css" rel="stylesheet"></head><body><script src="/assets/index.js"></script></body></html>');
      return;
    }

    if (url.pathname === '/assets/index.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('console.log("ship");');
      return;
    }

    if (url.pathname === '/assets/index.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end('body{font-family:sans-serif;}');
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND' });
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

  if (!server.listening) {
    return null;
  }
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

async function runEvidence(env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/plugforge-live-evidence.mjs', ...args], {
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
