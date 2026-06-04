import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

test('rejects bundle evidence when referenced assets fail', async (t) => {
  const server = await startMockShip(t, { brokenAssets: true });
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

    assert.notEqual(result.code, 0);

    const evidence = JSON.parse(await readFile(join(tempDir, 'plugforge-live-evidence.json'), 'utf8'));
    const bundleCheck = evidence.checks.find((check) => check.name === 'bundle_size');
    assert.equal(bundleCheck?.result, 'fail');
    assert.deepEqual(bundleCheck?.details.failed_assets, [{ path: '/assets/index.js', status: 404 }]);

    const bundle = JSON.parse(await readFile(join(tempDir, 'plugforge-live-bundle.json'), 'utf8'));
    assert.equal(bundle.index_ok, true);
    assert.equal(bundle.assets.find((asset) => asset.path === '/assets/index.js')?.ok, false);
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

test('rejects OAuth tokens from a different app than the grader metadata', async (t) => {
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
      SHIP_GRADER_OAUTH_ACCESS_TOKEN: 'token',
      SHIP_GRADER_OAUTH_CLIENT_ID: 'ship_oac_other',
      SHIP_GRADER_OAUTH_REDIRECT_URI: 'https://grader.example.test/callback',
      SHIP_GRADER_OAUTH_WORKSPACE_ID: '11111111-1111-4111-8111-111111111111',
    }, ['--require-grader-metadata']);

    assert.notEqual(result.code, 0);

    const evidence = JSON.parse(await readFile(join(tempDir, 'plugforge-live-evidence.json'), 'utf8'));
    const graderCheck = evidence.checks.find((check) => check.name === 'grader_oauth_app');
    assert.equal(graderCheck?.result, 'fail');
    assert.deepEqual(graderCheck?.details.mismatches, ['client_id']);
    assert.doesNotMatch(JSON.stringify(evidence), /ship_oac_other"/);
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('rejects stale regression artifact commits', async (t) => {
  const server = await startMockShip(t);
  if (!server) {
    return;
  }
  const tempDir = await mkdtemp(join(tmpdir(), 'ship-live-evidence-'));
  const databasePointer = join(tempDir, 'latest-database.json');
  const testsPointer = join(tempDir, 'latest-tests.json');
  const ttfeEvidence = join(tempDir, 'ttfe-drill.json');
  const databaseRunDir = join(tempDir, 'database-run');
  const testsRunDir = join(tempDir, 'tests-run');

  try {
    await writeAuditRun(databasePointer, databaseRunDir, {
      suite: 'database',
      gitSha: 'old-sha',
      metrics: {
        status: 'complete',
        deliverable_values: {
          total_queries_per_flow: { 'load main page': 8 },
          n_plus_one_detected: { 'load main page': false },
        },
      },
    });
    await writeAuditRun(testsPointer, testsRunDir, {
      suite: 'tests',
      gitSha: 'test-sha',
      metrics: {
        status: 'complete',
        deliverable_values: {
          total_tests: 10,
          fail_count: 0,
          flaky_count: 0,
        },
      },
    });
    await writeJson(ttfeEvidence, {
      drill: 'ttfe',
      status: 'pass',
      commit: 'test-sha',
      total_elapsed_ms: 1200,
      threshold_ms: 60000,
    });

    const result = await runEvidence({
      SHIP_URL: server.url,
      SHIP_EXPECTED_COMMIT: 'test-sha',
      SHIP_EVIDENCE_OUTPUT_DIR: tempDir,
      SHIP_QUERY_COUNT_EVIDENCE_PATH: databasePointer,
      SHIP_AUDIT_TEST_EVIDENCE_PATH: testsPointer,
      SHIP_TTFE_PUBLIC_EVIDENCE_PATH: ttfeEvidence,
    }, ['--public-only', '--require-regression-artifacts']);

    assert.notEqual(result.code, 0);

    const evidence = JSON.parse(await readFile(join(tempDir, 'plugforge-live-evidence.json'), 'utf8'));
    const queryCheck = evidence.checks.find((check) => check.name === 'query_count');
    assert.equal(queryCheck?.result, 'fail');
    assert.equal(queryCheck?.details.expected_commit, 'test-sha');
    assert.equal(queryCheck?.details.measured_commit, 'old-sha');
  } finally {
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

async function startMockShip(t, options = {}) {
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
      if (options.brokenAssets) {
        sendJson(res, 404, { code: 'NOT_FOUND' });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('console.log("ship");');
      return;
    }

    if (url.pathname === '/assets/index.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end('body{font-family:sans-serif;}');
      return;
    }

    if (url.pathname === '/api/v1/me') {
      sendJson(res, 200, {
        app: {
          id: '22222222-2222-4222-8222-222222222222',
          clientId: 'ship_oac_live',
          name: 'Live Grader App',
        },
        user: {
          id: '33333333-3333-4333-8333-333333333333',
          email: 'grader@example.test',
          name: 'Grader User',
        },
        workspace: {
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Grader Workspace',
          role: 'admin',
        },
        scopes: ['documents:read'],
        token_id: '44444444-4444-4444-8444-444444444444',
        request_id: 'req_mock',
      });
      return;
    }

    if (url.pathname === '/api/v1/documents' && req.method === 'GET') {
      sendJson(res, 200, { data: [] });
      return;
    }

    if (url.pathname === '/api/v1/documents' && req.method === 'POST') {
      sendJson(res, 403, {
        code: 'forbidden',
        details: { required_scope: 'documents:write' },
      });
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

async function writeAuditRun(pointerPath, runDir, { suite, gitSha, metrics }) {
  await mkdir(runDir, { recursive: true });
  await writeJson(pointerPath, {
    run_id: `${suite}-run`,
    suite,
    phase: 'baseline',
    path: runDir,
    created_at: '2026-06-04T00:00:00.000Z',
  });
  await writeJson(join(runDir, 'manifest.json'), {
    run_id: `${suite}-run`,
    phase: 'baseline',
    suite,
    git_sha: gitSha,
  });
  await writeJson(join(runDir, 'metrics.json'), metrics);
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}
