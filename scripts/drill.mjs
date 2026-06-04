#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const command = process.argv[2];
const supportedCommands = new Set(['ttfe', 'oauth-refresh-rotation', 'webhook-replay-idempotency']);

if (!supportedCommands.has(command)) {
  console.error('Usage: pnpm drill <ttfe|oauth-refresh-rotation|webhook-replay-idempotency>');
  process.exit(1);
}

const timings = [];
const runId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const drillStartedAtMs = performance.now();
const databaseUrl = process.env.DATABASE_URL;
const pnpmBin = process.env.SHIP_PNPM_BIN ?? 'pnpm';
const cliCommandTimeoutMs = parsePositiveInteger(process.env.SHIP_TTFE_CLI_TIMEOUT_MS, 45_000);
const tailCommandTimeoutMs = parsePositiveInteger(process.env.SHIP_TTFE_TAIL_TIMEOUT_MS, 20_000);
const maxElapsedMs = parsePositiveInteger(process.env.SHIP_TTFE_MAX_ELAPSED_MS, 60_000);
const evidencePath = process.env.SHIP_TTFE_EVIDENCE_PATH;
const evidenceCommit = process.env.SHIP_EXPECTED_COMMIT ?? process.env.CI_COMMIT_SHA ?? process.env.GIT_COMMIT_SHA ?? null;

if (!databaseUrl) {
  console.error('DATABASE_URL is required for `pnpm drill ttfe`.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
const evidenceStartedAt = new Date().toISOString();
const evidenceChecks = [];
let apiProcess;
let tailProcess;
let tailResultPromise;
let tempDir;
let workspaceId;
let userId;
let userEmail;
let ShipClient;
let shipBin;

if (command === 'oauth-refresh-rotation') {
  await runStandaloneDrill('oauth-refresh-rotation', runOAuthRefreshRotationDrill);
  process.exit(0);
}

if (command === 'webhook-replay-idempotency') {
  await runStandaloneDrill('webhook-replay-idempotency', runWebhookReplayIdempotencyDrill);
  process.exit(0);
}

try {
  await timed('build cli and sdk packages', async () => {
    await runCommand('sdk/node_modules/.bin/tsc', ['-p', 'sdk/tsconfig.json']);
    await runCommand('integrations/cli/node_modules/.bin/tsc', ['-p', 'integrations/cli/tsconfig.json']);
  });
  tempDir = await mkdtemp(join(normalizedTmpdir(), 'ship-ttfe-'));
  ({ ShipClient, shipBin } = await timed('install SDK and CLI tarballs in clean temp project', async () => {
    const installed = await installExternalToolsInTempProject(tempDir);
    const sdk = await import(installed.sdkModuleUrl);
    return { ShipClient: sdk.ShipClient, shipBin: installed.shipBin };
  }));
  recordCheck('external_install', 'passed');

  const provisioned = await timed('provision clean drill workspace', () => provisionDrillWorkspace());
  workspaceId = provisioned.workspaceId;
  userId = provisioned.userId;
  userEmail = provisioned.email;
  recordCheck('provision_workspace', 'passed', { workspace_id: workspaceId });

  const apiPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  apiProcess = await timed('start local Ship API test server', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: join(process.cwd(), 'api'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(apiPort),
        CORS_ORIGIN: 'http://127.0.0.1:5173',
        TMPDIR: normalizedTmpdir(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    await waitForHttp(`${baseUrl}/health`, 15000);
    return child;
  });

  const tokenPath = join(tempDir, 'tokens.json');

  await timed('run ship login device flow', async () => {
    let slowDownProofPromise;
    const login = spawn(
      shipBin,
      [
        'login',
        '--base-url',
        baseUrl,
        '--client-id',
        provisioned.clientId,
        '--scope',
        'documents:read documents:write webhooks:manage',
      ],
      {
        cwd: tempDir,
        env: {
          ...process.env,
          SHIP_TOKEN_STORE_PATH: tokenPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let printedUserCode = false;
    login.stdout.setEncoding('utf8');
    login.stdout.on('data', (chunk) => {
      const match = chunk.match(/Code:\s*([A-Z0-9-]+)/);
      if (!slowDownProofPromise && match?.[1]) {
        slowDownProofPromise = forceDeviceLoginSlowDownThenApprove({
          baseUrl,
          sessionId: provisioned.sessionId,
          userCode: match[1],
        }).catch((error) => {
          login.kill('SIGTERM');
          throw error;
        });
      }
      if (!printedUserCode && match?.[1]) {
        printedUserCode = true;
        slowDownProofPromise.catch((error) => {
          login.kill('SIGTERM');
          console.error(error.message);
        });
      }
    });

    const result = await waitForChild(login, {
      label: 'ship login device flow',
      redact: true,
      timeoutMs: cliCommandTimeoutMs,
    });
    if (result.code !== 0) {
      throw new Error(`ship login failed: ${result.stderr || result.stdout}`);
    }
    if (!printedUserCode) {
      throw new Error('ship login did not print a device user code');
    }
    if (!slowDownProofPromise) {
      throw new Error('ship login did not start slow_down proof orchestration');
    }
    const slowDownProof = await slowDownProofPromise;
    recordCheck('device_login_slow_down', 'passed', {
      initial_interval_seconds: 5,
      slow_down_interval_seconds: slowDownProof.intervalSeconds,
      elapsed_after_slow_down_seconds: slowDownProof.elapsedAfterSlowDownSeconds,
      proof: 'real oauth token endpoint returned slow_down and CLI waited for the increased interval before token storage',
    });
  });
  recordCheck('device_login', 'passed');

  const tokenSet = JSON.parse(await readFile(tokenPath, 'utf8'));
  const client = new ShipClient({ baseUrl, token: tokenSet.accessToken });

  const me = await timed('call SDK me() from clean temp install', () => client.me());
  if (me.user.email !== userEmail) {
    throw new Error(`SDK me() returned ${me.user.email}, expected ${userEmail}`);
  }
  recordCheck('sdk_auth', 'passed');

  const tailPort = await getFreePort();
  const tailPath = '/ship-webhook-tail';
  const tailUrl = `http://127.0.0.1:${tailPort}${tailPath}`;
  const subscription = await timed('register document.created webhook subscription', () => (
    client.webhooks.create({
      target_url: tailUrl,
      event_types: ['document.created'],
    })
  ));
  recordCheck('webhook_subscription', 'passed', { webhook_subscription_id: subscription.id });

  tailProcess = spawn(
    shipBin,
    [
      'webhooks',
      'tail',
      '--base-url',
      baseUrl,
      '--once',
      '--listen-host',
      '127.0.0.1',
      '--listen-port',
      String(tailPort),
      '--listen-path',
      tailPath,
      '--signing-secret',
      subscription.signing_secret,
      '--timeout-ms',
      '10000',
    ],
    {
      cwd: tempDir,
      env: {
        ...process.env,
        SHIP_TOKEN_STORE_PATH: tokenPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  // Arm the child wait immediately so a fast webhook receipt cannot exit before
  // the parent observes the close event.
  tailResultPromise = waitForChild(tailProcess, {
    label: 'ship webhooks tail',
    redact: true,
    timeoutMs: tailCommandTimeoutMs,
  });
  await timed('wait for ship webhooks tail listener', () => waitForTcp('127.0.0.1', tailPort, 5000));

  const created = await timed('run ship docs create --title hello', async () => {
    const result = await runCommand(
      shipBin,
      [
        'docs',
        'create',
        '--base-url',
        baseUrl,
        '--title',
        'hello',
      ],
      {
        cwd: tempDir,
        env: {
          ...process.env,
          SHIP_TOKEN_STORE_PATH: tokenPath,
        },
        label: 'ship docs create',
        timeoutMs: cliCommandTimeoutMs,
      },
    );
    return JSON.parse(result.stdout);
  });
  recordCheck('document_create', 'passed', { document_id: created.id });

  const tailResult = await timed('run ship webhooks tail', () => tailResultPromise);
  tailProcess = undefined;
  tailResultPromise = undefined;
  if (tailResult.code !== 0) {
    throw new Error(`ship webhooks tail failed: ${tailResult.stderr || tailResult.stdout}`);
  }
  const tailed = JSON.parse(tailResult.stdout);
  if (
    tailed.verification?.ok !== true
    || tailed.verification?.sdk_helper !== 'verifyWebhook'
    || tailed.webhook_subscription_id !== subscription.id
    || tailed.idempotency_key !== tailed.payload?.id
    || tailed.payload?.data?.document?.id !== created.id
  ) {
    throw new Error('ship webhooks tail did not print a verified signed payload with idempotency metadata');
  }
  recordCheck('webhook_delivery_verification', 'passed', {
    webhook_subscription_id: subscription.id,
    document_id: created.id,
    sdk_helper: tailed.verification.sdk_helper,
  });

  const replayed = await timed('portal replay public API smoke', async () => {
    const deliveries = await client.webhooks.listDeliveries({ limit: 10 });
    const delivery = deliveries.data.find((row) => row.webhook_subscription_id === subscription.id);
    if (!delivery) {
      throw new Error('No delivery row found for replay smoke');
    }
    return client.webhooks.replayDelivery(delivery.id);
  });
  recordCheck('delivery_replay', 'passed', { replay_delivery_status: replayed.status });

  await timed('remove drill workspace', () => cleanupDrillRows({ workspaceId, userId, userEmail }));
  workspaceId = undefined;
  userId = undefined;
  userEmail = undefined;
  await rm(tempDir, { recursive: true, force: true });
  tempDir = undefined;

  const totalElapsedMs = getTotalElapsedMs();
  recordCheck('total_elapsed_threshold', totalElapsedMs < maxElapsedMs ? 'passed' : 'failed', {
    total_elapsed_ms: totalElapsedMs,
    threshold_ms: maxElapsedMs,
  });
  if (totalElapsedMs >= maxElapsedMs) {
    throw new Error(`TTFE drill exceeded ${maxElapsedMs}ms threshold: ${totalElapsedMs}ms`);
  }

  console.log('TTFE drill passed');
  console.log(`total_elapsed_ms=${totalElapsedMs}`);
  console.log(`threshold_ms=${maxElapsedMs}`);
  console.log(`document_id=${created.id}`);
  console.log(`webhook_subscription_id=${subscription.id}`);
  console.log(`replay_delivery_status=${replayed.status}`);
  for (const item of timings) {
    console.log(`${item.name}: ${item.ms}ms`);
  }
  await writeEvidence('passed', {
    document_id: created.id,
    webhook_subscription_id: subscription.id,
    replay_delivery_status: replayed.status,
  });
} catch (error) {
  if (apiProcess) apiProcess.kill('SIGTERM');
  if (tailProcess) tailProcess.kill('SIGTERM');
  if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  if (workspaceId || userId || userEmail) {
    await cleanupDrillRows({ workspaceId, userId, userEmail }).catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
  await writeEvidence('failed', {
    failure: safeFailureMessage(error),
  }).catch(() => undefined);
  console.error(error instanceof Error ? error.message : 'TTFE drill failed');
  process.exit(1);
}

if (apiProcess) apiProcess.kill('SIGTERM');
await pool.end();

async function runStandaloneDrill(drillName, fn) {
  try {
    await fn();
    if (apiProcess) apiProcess.kill('SIGTERM');
    await pool.end();
  } catch (error) {
    if (apiProcess) apiProcess.kill('SIGTERM');
    if (workspaceId || userId || userEmail) {
      await cleanupDrillRows({ workspaceId, userId, userEmail }).catch(() => undefined);
    }
    await pool.end().catch(() => undefined);
    await writeStandaloneEvidence(drillName, 'failed', {
      failure: safeFailureMessage(error),
    }).catch(() => undefined);
    console.error(error instanceof Error ? error.message : `${drillName} drill failed`);
    process.exit(1);
  }
}

async function runOAuthRefreshRotationDrill() {
  const provisioned = await timed('provision OAuth refresh drill workspace', () => (
    provisionDrillWorkspace({
      appName: 'OAuth Refresh Rotation Drill App',
      clientIdPrefix: 'ship_oac_refresh',
      emailPrefix: 'refresh',
      workspaceNamePrefix: 'OAuth Refresh Drill',
      scopes: ['documents:read'],
    })
  ));
  workspaceId = provisioned.workspaceId;
  userId = provisioned.userId;
  userEmail = provisioned.email;

  const baseUrl = await timed('start local Ship API test server', startLocalApiServer);
  const tokenSet = await timed('complete OAuth device grant through public token endpoint', () => (
    mintDeviceGrantToken({
      baseUrl,
      clientId: provisioned.clientId,
      sessionId: provisioned.sessionId,
      scope: ['documents:read'],
    })
  ));

  const firstRefresh = await timed('exchange refresh token through public OAuth endpoint', () => (
    exchangeRefreshToken(baseUrl, provisioned.clientId, tokenSet.refresh_token)
  ));
  if (!firstRefresh.refresh_token || firstRefresh.refresh_token === tokenSet.refresh_token) {
    throw new Error('OAuth refresh exchange did not rotate the refresh token');
  }

  const reuse = await timed('reuse original refresh token and verify invalid_grant', () => (
    exchangeRefreshToken(baseUrl, provisioned.clientId, tokenSet.refresh_token, { allowError: true })
  ));
  if (reuse.error !== 'invalid_grant') {
    throw new Error(`Expected refresh token reuse to return invalid_grant, received ${JSON.stringify(reuse)}`);
  }

  const childAfterReuse = await timed('verify refresh-token family revocation', () => (
    exchangeRefreshToken(baseUrl, provisioned.clientId, firstRefresh.refresh_token, { allowError: true })
  ));
  if (childAfterReuse.error !== 'invalid_grant') {
    throw new Error('Expected rotated child refresh token to be revoked after family reuse detection');
  }

  await timed('remove OAuth refresh drill workspace', () => cleanupDrillRows({
    workspaceId: provisioned.workspaceId,
    userId: provisioned.userId,
    userEmail: provisioned.email,
  }));
  workspaceId = undefined;
  userId = undefined;
  userEmail = undefined;

  await writeStandaloneEvidence('oauth-refresh-rotation', 'passed', {
    checks: [
      'device_grant_token_minted',
      'refresh_token_rotated',
      'original_refresh_token_reuse_rejected_invalid_grant',
      'refresh_token_family_revoked_after_reuse',
    ],
  });
  console.log('OAuth refresh rotation drill passed');
}

async function runWebhookReplayIdempotencyDrill() {
  const provisioned = await timed('provision webhook replay drill workspace', () => (
    provisionDrillWorkspace({
      appName: 'Webhook Replay Idempotency Drill App',
      clientIdPrefix: 'ship_oac_replay',
      emailPrefix: 'replay',
      workspaceNamePrefix: 'Webhook Replay Drill',
      scopes: ['documents:read', 'documents:write', 'webhooks:manage'],
    })
  ));
  workspaceId = provisioned.workspaceId;
  userId = provisioned.userId;
  userEmail = provisioned.email;

  const baseUrl = await timed('start local Ship API test server', startLocalApiServer);
  const tokenSet = await timed('complete OAuth device grant through public token endpoint', () => (
    mintDeviceGrantToken({
      baseUrl,
      clientId: provisioned.clientId,
      sessionId: provisioned.sessionId,
      scope: ['documents:read', 'documents:write', 'webhooks:manage'],
    })
  ));

  const receiver = await startIdempotencyReceiver();
  let replayResult;
  try {
    const subscription = await timed('create webhook subscription through public API', () => (
      publicApiRequest(baseUrl, tokenSet.access_token, '/api/v1/webhooks', {
        method: 'POST',
        body: {
          target_url: receiver.url,
          event_types: ['document.created'],
        },
      })
    ));

    await timed('create document through public API', () => (
      publicApiRequest(baseUrl, tokenSet.access_token, '/api/v1/documents', {
        method: 'POST',
        body: {
          title: `Webhook replay drill ${runId}`,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Replay proof' }] }] },
        },
      })
    ));

    const firstDelivery = await receiver.waitForDeliveries(1, 10_000);
    const delivery = await timed('wait for webhook delivery to become replayable', () => (
      waitForReplayableDelivery({
        baseUrl,
        token: tokenSet.access_token,
        subscriptionId: subscription.id,
        timeoutMs: 10_000,
      })
    ));

    replayResult = await timed('replay webhook delivery through public API', () => (
      publicApiRequest(baseUrl, tokenSet.access_token, `/api/v1/webhooks/deliveries/${encodeURIComponent(delivery.id)}/replay`, {
        method: 'POST',
      })
    ));
    const deliveries = await receiver.waitForDeliveries(2, 10_000);
    const firstKey = firstDelivery[0]?.idempotencyKey;
    const replayKey = deliveries[1]?.idempotencyKey;
    if (!firstKey || firstKey !== replayKey) {
      throw new Error('Webhook replay did not preserve the original Ship-Idempotency-Key');
    }
    if (deliveries[0]?.duplicate !== false || deliveries[1]?.duplicate !== true) {
      throw new Error('Receiver did not observe replay as a duplicate idempotency key');
    }
  } finally {
    await receiver.close();
  }

  await timed('remove webhook replay drill workspace', () => cleanupDrillRows({
    workspaceId: provisioned.workspaceId,
    userId: provisioned.userId,
    userEmail: provisioned.email,
  }));
  workspaceId = undefined;
  userId = undefined;
  userEmail = undefined;

  await writeStandaloneEvidence('webhook-replay-idempotency', 'passed', {
    replay_status: replayResult?.status,
    checks: [
      'webhook_subscription_created_public_api',
      'document_created_public_api',
      'replay_delivery_public_api',
      'ship_idempotency_key_preserved',
      'subscriber_duplicate_detected',
    ],
  });
  console.log('Webhook replay idempotency drill passed');
}

async function timed(name, fn) {
  const started = performance.now();
  const result = await fn();
  timings.push({ name, ms: Math.round(performance.now() - started) });
  return result;
}

function recordCheck(name, status, details = {}) {
  evidenceChecks.push({
    name,
    status,
    ...details,
    completed_at: new Date().toISOString(),
  });
}

async function writeEvidence(status, details = {}) {
  if (!evidencePath) return;

  await mkdir(dirname(evidencePath), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify({
    drill: 'ttfe',
    status,
    commit: evidenceCommit,
    run_id: runId,
    started_at: evidenceStartedAt,
    completed_at: new Date().toISOString(),
    total_elapsed_ms: getTotalElapsedMs(),
    threshold_ms: maxElapsedMs,
    flake_policy: {
      automatic_retries: 0,
      target_consecutive_ci_passes: 20,
      failure_policy: 'Any TTFE drill failure or threshold breach is a product or drill bug and must fail the job.',
    },
    checks: evidenceChecks,
    timings_ms: Object.fromEntries(timings.map((item) => [item.name, item.ms])),
    ...details,
  }, null, 2)}\n`);
}

async function writeStandaloneEvidence(drillName, status, details = {}) {
  if (!evidencePath) return;

  await mkdir(dirname(evidencePath), { recursive: true });
  await writeFile(evidencePath, `${JSON.stringify({
    drill: drillName,
    status,
    commit: evidenceCommit,
    run_id: runId,
    started_at: evidenceStartedAt,
    completed_at: new Date().toISOString(),
    total_elapsed_ms: getTotalElapsedMs(),
    timings_ms: Object.fromEntries(timings.map((item) => [item.name, item.ms])),
    ...details,
  }, null, 2)}\n`);
}

async function startLocalApiServer() {
  const apiPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  apiProcess = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: join(process.cwd(), 'api'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(apiPort),
      CORS_ORIGIN: 'http://127.0.0.1:5173',
      TMPDIR: normalizedTmpdir(),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProcess.stderr.setEncoding('utf8');
  apiProcess.stderr.on('data', (chunk) => process.stderr.write(chunk));
  await waitForHttp(`${baseUrl}/health`, 15000);
  return baseUrl;
}

async function mintDeviceGrantToken({ baseUrl, clientId, sessionId, scope }) {
  const deviceCode = await oauthFormRequest(baseUrl, '/oauth/device/code', {
    client_id: clientId,
    ...(scope?.length ? { scope: scope.join(' ') } : {}),
  });
  await approveDeviceCode(baseUrl, sessionId, deviceCode.user_code);
  const tokenResponse = await oauthFormRequest(baseUrl, '/oauth/token', {
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    device_code: deviceCode.device_code,
    client_id: clientId,
  });
  if (!tokenResponse.access_token || !tokenResponse.refresh_token) {
    throw new Error('OAuth device grant did not return an access token and refresh token');
  }
  return tokenResponse;
}

async function exchangeRefreshToken(baseUrl, clientId, refreshToken, options = {}) {
  return oauthFormRequest(baseUrl, '/oauth/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  }, options);
}

async function oauthFormRequest(baseUrl, path, fields, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(fields).toString(),
  });
  const body = await parseJsonResponse(response);
  if (!response.ok && !options.allowError) {
    throw new Error(`OAuth request ${path} failed with HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  return body;
}

async function publicApiRequest(baseUrl, token, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await parseJsonResponse(response);
  if (!response.ok) {
    throw new Error(`Public API request ${path} failed with HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  return body.data ?? body;
}

async function waitForReplayableDelivery({ baseUrl, token, subscriptionId, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = 'missing';

  while (Date.now() < deadline) {
    const deliveryRows = await publicApiRequest(
      baseUrl,
      token,
      '/api/v1/webhooks/deliveries?event_type=document.created&limit=10'
    );
    const delivery = deliveryRows.find((row) => row.webhook_subscription_id === subscriptionId);
    if (delivery) {
      lastStatus = delivery.status;
      if (delivery.status !== 'pending') {
        return delivery;
      }
    }
    await delay(100);
  }

  throw new Error(`Timed out waiting for webhook delivery to become replayable; last status was ${lastStatus}`);
}

async function parseJsonResponse(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Expected JSON response from ${response.url}, received: ${text.slice(0, 500)}`);
  }
}

async function startIdempotencyReceiver() {
  const port = await getFreePort();
  const seen = new Set();
  const deliveries = [];
  let notify;
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const idempotencyKey = String(request.headers['ship-idempotency-key'] ?? '');
      const duplicate = seen.has(idempotencyKey);
      if (idempotencyKey) seen.add(idempotencyKey);
      deliveries.push({
        idempotencyKey,
        duplicate,
        signature: String(request.headers['ship-signature'] ?? ''),
        bodyBytes: Buffer.concat(chunks).length,
      });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, duplicate }));
      notify?.();
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${port}/ship-webhook-replay`,
    waitForDeliveries(count, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      return new Promise((resolve, reject) => {
        const check = () => {
          if (deliveries.length >= count) {
            notify = undefined;
            resolve([...deliveries]);
            return;
          }
          if (Date.now() >= deadline) {
            notify = undefined;
            reject(new Error(`Timed out waiting for ${count} webhook deliveries; received ${deliveries.length}`));
            return;
          }
          notify = check;
          setTimeout(check, 50);
        };
        check();
      });
    },
    close() {
      return closeServer(server);
    },
  };
}

function getTotalElapsedMs() {
  return Math.round(performance.now() - drillStartedAtMs);
}

function safeFailureMessage(error) {
  const message = error instanceof Error ? error.message : 'TTFE drill failed';
  return message
    .replace(/(access[_-]?token|refresh[_-]?token|client[_-]?secret|password|authorization)(["'=:\s]+)[^"',\s]+/gi, '$1$2[redacted]')
    .slice(0, 2000);
}

async function installExternalToolsInTempProject(projectDir) {
  const packDir = join(projectDir, 'pack');
  await mkdir(packDir, { recursive: true });
  await writeFile(join(projectDir, 'package.json'), JSON.stringify({
    name: 'ship-ttfe-external-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
  }, null, 2));
  await writeFile(join(projectDir, 'pnpm-workspace.yaml'), 'packages: []\n');
  await runCommand(pnpmBin, ['pack', '--pack-destination', packDir], {
    cwd: join(process.cwd(), 'sdk'),
    redact: true,
  });
  await runCommand(pnpmBin, ['pack', '--pack-destination', packDir], {
    cwd: join(process.cwd(), 'integrations', 'cli'),
    redact: true,
  });

  const tarballs = await readdir(packDir);
  const sdkTarball = tarballs.find((entry) => entry.startsWith('ship-sdk-') && entry.endsWith('.tgz'));
  const cliTarball = tarballs.find((entry) => entry.startsWith('ship-cli-') && entry.endsWith('.tgz'));
  if (!sdkTarball) {
    throw new Error('SDK pack did not produce a ship-sdk .tgz file');
  }
  if (!cliTarball) {
    throw new Error('CLI pack did not produce a ship-cli .tgz file');
  }

  await writeFile(join(projectDir, 'package.json'), JSON.stringify({
    name: 'ship-ttfe-external-consumer',
    version: '0.0.0',
    private: true,
    type: 'module',
    pnpm: {
      overrides: {
        '@ship/sdk': `file:${join(packDir, sdkTarball)}`,
      },
    },
  }, null, 2));

  await runCommand(pnpmBin, ['add', join(packDir, sdkTarball), join(packDir, cliTarball), '--ignore-scripts'], {
    cwd: projectDir,
    redact: true,
  });

  const sdkConsumerModulePath = join(projectDir, 'ship-sdk-consumer.mjs');
  await writeFile(sdkConsumerModulePath, "export { ShipClient } from '@ship/sdk';\n");

  return {
    sdkModuleUrl: pathToFileURL(sdkConsumerModulePath).href,
    shipBin: join(projectDir, 'node_modules', '.bin', 'ship'),
  };
}

async function provisionDrillWorkspace(options = {}) {
  const clientId = `${options.clientIdPrefix ?? 'ship_oac_ttfe'}_${runId}`;
  const sessionId = crypto.randomBytes(32).toString('hex');
  const email = `${options.emailPrefix ?? 'ttfe'}-${runId}@ship.local`;
  const scopes = options.scopes ?? ['documents:read', 'documents:write', 'webhooks:manage'];

  const workspace = await pool.query(
    `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
    [`${options.workspaceNamePrefix ?? 'TTFE Drill'} ${runId}`],
  );
  const currentWorkspaceId = workspace.rows[0].id;
  workspaceId = currentWorkspaceId;

  const user = await pool.query(
    `INSERT INTO users (email, name, last_workspace_id)
     VALUES ($1, 'TTFE Drill User', $2)
     RETURNING id`,
    [email, currentWorkspaceId],
  );
  const currentUserId = user.rows[0].id;
  userId = currentUserId;
  userEmail = email;

  await pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ($1, $2, 'admin')`,
    [currentWorkspaceId, currentUserId],
  );

  await pool.query(
    `INSERT INTO oauth_apps (
       workspace_id, owner_user_id, name, client_id, client_secret_hash,
       client_type, redirect_uris, requested_scopes
     )
     VALUES ($1, $2, $3, $4, NULL, 'public', $5, $6)`,
    [
      currentWorkspaceId,
      currentUserId,
      options.appName ?? 'TTFE Drill CLI App',
      clientId,
      ['http://127.0.0.1/callback'],
      scopes,
    ],
  );

  await pool.query(
    `INSERT INTO sessions (id, user_id, workspace_id, expires_at, last_activity, user_agent, ip_address)
     VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes', NOW(), 'ttfe-drill', '127.0.0.1')`,
    [sessionId, currentUserId, currentWorkspaceId],
  );

  return { workspaceId: currentWorkspaceId, userId: currentUserId, email, clientId, sessionId };
}

async function approveDeviceCode(baseUrl, sessionId, userCode) {
  const getResponse = await fetch(`${baseUrl}/oauth/device/verify?user_code=${encodeURIComponent(userCode)}`, {
    headers: {
      Cookie: `session_id=${sessionId}`,
    },
  });
  const html = await getResponse.text();
  if (!getResponse.ok) {
    throw new Error(`Device approval page failed with HTTP ${getResponse.status}: ${html}`);
  }

  const csrfToken = extractHiddenInput(html, 'csrf_token');
  const normalizedUserCode = extractHiddenInput(html, 'user_code') || userCode;
  const form = new URLSearchParams({
    user_code: normalizedUserCode,
    csrf_token: csrfToken,
    decision: 'approve',
  });

  const postResponse = await fetch(`${baseUrl}/oauth/device/verify`, {
    method: 'POST',
    headers: {
      Cookie: `session_id=${sessionId}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });
  if (!postResponse.ok) {
    throw new Error(`Device approval POST failed with HTTP ${postResponse.status}: ${await postResponse.text()}`);
  }
}

async function forceDeviceLoginSlowDownThenApprove({ baseUrl, sessionId, userCode }) {
  const firstPoll = await waitForFirstDevicePoll(userCode, 15000);
  const forcedIntervalSeconds = Math.max(firstPoll.intervalSeconds + 5, 10);
  await forceNextDevicePollToSlowDown(userCode, forcedIntervalSeconds);
  const slowDownProof = await waitForDeviceSlowDown(userCode, 15000, forcedIntervalSeconds);
  await approveDeviceCode(baseUrl, sessionId, userCode);
  const tokenExchangeProof = await waitForDeviceTokenExchangeAfterSlowDown(userCode, slowDownProof, 25000);
  return { ...slowDownProof, ...tokenExchangeProof };
}

async function waitForFirstDevicePoll(userCode, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  const userCodeHash = hashOAuthToken(normalizeUserCode(userCode));

  while (Date.now() < deadline) {
    const result = await pool.query(
      `SELECT poll_interval_seconds, last_poll_at
       FROM oauth_device_codes
       WHERE user_code_hash = $1
         AND consumed_at IS NULL
         AND expires_at > NOW()`,
      [userCodeHash],
    );
    const deviceCode = result.rows[0];
    if (deviceCode?.last_poll_at) {
      return { intervalSeconds: Number(deviceCode.poll_interval_seconds) };
    }
    await delay(100);
  }

  throw new Error('Timed out waiting for first OAuth device poll');
}

async function forceNextDevicePollToSlowDown(userCode, intervalSeconds) {
  const result = await pool.query(
    `UPDATE oauth_device_codes
     SET poll_interval_seconds = $2,
         last_poll_at = NOW()
     WHERE user_code_hash = $1
       AND consumed_at IS NULL
       AND expires_at > NOW()
     RETURNING id`,
    [hashOAuthToken(normalizeUserCode(userCode)), intervalSeconds],
  );
  if (!result.rows[0]) {
    throw new Error('Unable to prime device code for slow_down proof');
  }
}

async function waitForDeviceSlowDown(userCode, timeoutMs, forcedIntervalSeconds) {
  const deadline = Date.now() + timeoutMs;
  const userCodeHash = hashOAuthToken(normalizeUserCode(userCode));

  while (Date.now() < deadline) {
    const result = await pool.query(
      `SELECT poll_interval_seconds, last_poll_at
       FROM oauth_device_codes
       WHERE user_code_hash = $1`,
      [userCodeHash],
    );
    const intervalSeconds = Number(result.rows[0]?.poll_interval_seconds);
    if (intervalSeconds > forcedIntervalSeconds) {
      const slowDownAtMs = new Date(result.rows[0].last_poll_at).getTime();
      return { intervalSeconds, slowDownAtMs };
    }
    await refreshForcedSlowDownWindow(userCodeHash, forcedIntervalSeconds);
    await delay(100);
  }

  throw new Error('Timed out waiting for OAuth device slow_down proof');
}

async function waitForDeviceTokenExchangeAfterSlowDown(userCode, slowDownProof, timeoutMs) {
  const userCodeHash = hashOAuthToken(normalizeUserCode(userCode));
  const requiredWaitMs = slowDownProof.intervalSeconds * 1000;
  const dueAtMs = slowDownProof.slowDownAtMs + requiredWaitMs;
  const deadline = dueAtMs + timeoutMs;
  const clockToleranceMs = 250;

  while (Date.now() < deadline) {
    const result = await pool.query(
      `SELECT poll_interval_seconds, consumed_at
       FROM oauth_device_codes
       WHERE user_code_hash = $1`,
      [userCodeHash],
    );
    const deviceCode = result.rows[0];
    if (!deviceCode) {
      throw new Error('Device code disappeared before slow_down proof completed');
    }

    const intervalSeconds = Number(deviceCode.poll_interval_seconds);
    if (
      !deviceCode.consumed_at
      && intervalSeconds > slowDownProof.intervalSeconds
      && Date.now() + clockToleranceMs < dueAtMs
    ) {
      throw new Error(
        `CLI polled too early after slow_down; interval increased from ${slowDownProof.intervalSeconds}s to ${intervalSeconds}s before token exchange`,
      );
    }

    if (deviceCode.consumed_at) {
      const elapsedMs = new Date(deviceCode.consumed_at).getTime() - slowDownProof.slowDownAtMs;
      const elapsedSeconds = Number((elapsedMs / 1000).toFixed(3));
      if (elapsedMs + clockToleranceMs < requiredWaitMs) {
        throw new Error(
          `Device token exchange completed ${elapsedSeconds}s after slow_down, before required ${slowDownProof.intervalSeconds}s interval`,
        );
      }
      return { elapsedAfterSlowDownSeconds: elapsedSeconds };
    }

    await delay(100);
  }

  throw new Error(`Timed out waiting for device token exchange after ${slowDownProof.intervalSeconds}s slow_down interval`);
}

async function refreshForcedSlowDownWindow(userCodeHash, intervalSeconds) {
  await pool.query(
    `UPDATE oauth_device_codes
     SET poll_interval_seconds = $2,
         last_poll_at = NOW()
     WHERE user_code_hash = $1
       AND consumed_at IS NULL
       AND expires_at > NOW()
       AND poll_interval_seconds <= $2`,
    [userCodeHash, intervalSeconds],
  );
}

function extractHiddenInput(html, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`name="${escaped}" value="([^"]*)"`));
  return match?.[1] ?? '';
}

async function cleanupDrillRows({ workspaceId: id, userId: currentUserId, userEmail: currentUserEmail }) {
  if (id) {
    await pool.query('DELETE FROM workspaces WHERE id = $1', [id]);
  }

  if (currentUserId && currentUserEmail) {
    await pool.query(
      `DELETE FROM users
       WHERE id = $1
         AND email = $2
         AND (
           email LIKE 'ttfe-%@ship.local'
           OR email LIKE 'refresh-%@ship.local'
           OR email LIKE 'replay-%@ship.local'
         )`,
      [currentUserId, currentUserEmail],
    );
  }
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await closeServer(server);
  if (!address || typeof address === 'string') {
    throw new Error('Failed to allocate a TCP port');
  }
  return address.port;
}

async function waitForHttp(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // retry until the server starts
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function waitForTcp(host, port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.createConnection({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', (error) => {
        socket.destroy();
        if (Date.now() >= deadline) {
          reject(error);
          return;
        }
        setTimeout(attempt, 25);
      });
    };
    attempt();
  });
}

async function runCommand(commandName, args, options = {}) {
  const child = spawn(commandName, args, {
    cwd: options.cwd ?? process.cwd(),
    env: { ...(options.env ?? process.env), TMPDIR: normalizedTmpdir() },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await waitForChild(child, {
    label: options.label ?? `${commandName} ${args.join(' ')}`,
    redact: options.redact ?? false,
    timeoutMs: options.timeoutMs,
  });
  if (result.code !== 0) {
    throw new Error(`${commandName} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function waitForChild(child, options = {}) {
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let timeoutHandle;
  let killHandle;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (!options.redact) process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
    if (!options.redact) process.stderr.write(chunk);
  });
  if (options.timeoutMs) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      killHandle = setTimeout(() => {
        child.kill('SIGKILL');
      }, 2_000);
    }, options.timeoutMs);
  }
  return new Promise((resolve) => {
    child.on('close', (code, signal) => {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killHandle) clearTimeout(killHandle);
      if (timedOut) {
        const label = options.label ?? 'child process';
        stderr = `${stderr}${stderr ? '\n' : ''}${label} timed out after ${options.timeoutMs}ms`;
      }
      resolve({ code: timedOut ? 124 : code, signal, stdout, stderr });
    });
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function hashOAuthToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function normalizeUserCode(userCode) {
  return userCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizedTmpdir() {
  return tmpdir().replace(/^"|"$/g, '');
}

function parsePositiveInteger(value, fallback) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, received: ${value}`);
  }
  return parsed;
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
