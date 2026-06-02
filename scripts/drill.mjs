#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import pg from 'pg';

const command = process.argv[2];

if (command !== 'ttfe') {
  console.error('Usage: pnpm drill ttfe');
  process.exit(1);
}

const timings = [];
const runId = `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  console.error('DATABASE_URL is required for `pnpm drill ttfe`.');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl });
let apiProcess;
let listener;
let tailProcess;
let workspaceId;
let userId;
let userEmail;
let ShipClient;
let verifyWebhook;

try {
  await timed('build cli and sdk packages', async () => {
    await runCommand('sdk/node_modules/.bin/tsc', ['-p', 'sdk/tsconfig.json']);
    await runCommand('integrations/cli/node_modules/.bin/tsc', ['-p', 'integrations/cli/tsconfig.json']);
  });
  ({ ShipClient, verifyWebhook } = await import('@ship/sdk'));

  const provisioned = await timed('provision clean drill workspace', () => provisionDrillWorkspace());
  workspaceId = provisioned.workspaceId;
  userId = provisioned.userId;
  userEmail = provisioned.email;

  const apiPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${apiPort}`;
  apiProcess = await timed('start local Ship API test server', async () => {
    const child = spawn('./node_modules/.bin/tsx', ['src/index.ts'], {
      cwd: join(process.cwd(), 'api'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(apiPort),
        CORS_ORIGIN: 'http://127.0.0.1:5173',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => process.stderr.write(chunk));
    await waitForHttp(`${baseUrl}/health`, 15000);
    return child;
  });

  const listenerState = await timed('start local webhook listener', () => startWebhookListener());
  listener = listenerState.server;

  const tempDir = await mkdtemp(join(tmpdir(), 'ship-ttfe-'));
  const tokenPath = join(tempDir, 'tokens.json');

  await timed('run ship login device flow', async () => {
    const login = spawn(
      'node',
      [
        'integrations/cli/dist/cli.js',
        'login',
        '--base-url',
        baseUrl,
        '--client-id',
        provisioned.clientId,
        '--scope',
        'documents:read documents:write webhooks:manage',
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          SHIP_TOKEN_STORE_PATH: tokenPath,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let approved = false;
    login.stdout.setEncoding('utf8');
    login.stdout.on('data', (chunk) => {
      const match = chunk.match(/Code:\s*([A-Z0-9-]+)/);
      if (!approved && match?.[1]) {
        approved = true;
        approveDeviceCode(baseUrl, provisioned.sessionId, match[1]).catch((error) => {
          login.kill('SIGTERM');
          console.error(error.message);
        });
      }
    });

    const result = await waitForChild(login, { redact: true });
    if (result.code !== 0) {
      throw new Error(`ship login failed: ${result.stderr || result.stdout}`);
    }
    if (!approved) {
      throw new Error('ship login did not print a device user code');
    }
  });

  const tokenSet = JSON.parse(await readFile(tokenPath, 'utf8'));
  const client = new ShipClient({ baseUrl, token: tokenSet.accessToken });

  const subscription = await timed('register document.created webhook subscription', () => (
    client.webhooks.create({
      target_url: listenerState.url,
      event_types: ['document.created'],
    })
  ));

  const tailAfterAttemptedAt = new Date().toISOString();
  tailProcess = spawn(
    'node',
    [
      'integrations/cli/dist/cli.js',
      'webhooks',
      'tail',
      '--base-url',
      baseUrl,
      '--once',
      '--after-attempted-at',
      tailAfterAttemptedAt,
      '--timeout-ms',
      '10000',
      '--poll-interval-ms',
      '250',
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SHIP_TOKEN_STORE_PATH: tokenPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const created = await timed('run ship docs create --title hello', async () => {
    const result = await runCommand(
      'node',
      [
        'integrations/cli/dist/cli.js',
        'docs',
        'create',
        '--base-url',
        baseUrl,
        '--title',
        'hello',
      ],
      {
        env: {
          ...process.env,
          SHIP_TOKEN_STORE_PATH: tokenPath,
        },
      },
    );
    return JSON.parse(result.stdout);
  });

  const received = await timed('receive local webhook event', () => (
    listenerState.waitFor((delivery) => {
      const body = JSON.parse(delivery.rawBody);
      return body.data?.document?.id === created.id
        && delivery.headers['ship-webhook-id'] === subscription.id;
    }, 5000)
  ));

  await timed('verify signed event with SDK helper', async () => {
    const signature = String(received.headers['ship-signature'] ?? '');
    if (!verifyWebhook(received.rawBody, signature, subscription.signing_secret)) {
      throw new Error('SDK webhook verification failed');
    }
  });

  const tailResult = await timed('run ship webhooks tail', () => waitForChild(tailProcess, { redact: true }));
  tailProcess = undefined;
  if (tailResult.code !== 0) {
    throw new Error(`ship webhooks tail failed: ${tailResult.stderr || tailResult.stdout}`);
  }
  if (!tailResult.stdout.includes(subscription.id) || !tailResult.stdout.includes('success')) {
    throw new Error('ship webhooks tail did not print the successful delivery');
  }

  const replayed = await timed('portal replay public API smoke', async () => {
    const deliveries = await client.webhooks.listDeliveries({ limit: 10 });
    const delivery = deliveries.data.find((row) => row.webhook_subscription_id === subscription.id);
    if (!delivery) {
      throw new Error('No delivery row found for replay smoke');
    }
    return client.webhooks.replayDelivery(delivery.id);
  });

  await timed('remove drill workspace', () => cleanupDrillRows({ workspaceId, userId, userEmail }));
  workspaceId = undefined;
  userId = undefined;
  userEmail = undefined;
  await rm(tempDir, { recursive: true, force: true });

  console.log('TTFE drill passed');
  console.log(`document_id=${created.id}`);
  console.log(`webhook_subscription_id=${subscription.id}`);
  console.log(`replay_delivery_status=${replayed.status}`);
  for (const item of timings) {
    console.log(`${item.name}: ${item.ms}ms`);
  }
} catch (error) {
  if (apiProcess) apiProcess.kill('SIGTERM');
  if (tailProcess) tailProcess.kill('SIGTERM');
  if (listener) await closeServer(listener);
  if (workspaceId || userId || userEmail) {
    await cleanupDrillRows({ workspaceId, userId, userEmail }).catch(() => undefined);
  }
  await pool.end().catch(() => undefined);
  console.error(error instanceof Error ? error.message : 'TTFE drill failed');
  process.exit(1);
}

if (apiProcess) apiProcess.kill('SIGTERM');
if (listener) await closeServer(listener);
await pool.end();

async function timed(name, fn) {
  const started = performance.now();
  const result = await fn();
  timings.push({ name, ms: Math.round(performance.now() - started) });
  return result;
}

async function provisionDrillWorkspace() {
  const clientId = `ship_oac_ttfe_${runId}`;
  const clientSecret = `ship_oas_ttfe_${runId}`;
  const sessionId = crypto.randomBytes(32).toString('hex');
  const email = `ttfe-${runId}@ship.local`;

  const workspace = await pool.query(
    `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
    [`TTFE Drill ${runId}`],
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
       redirect_uris, requested_scopes
     )
     VALUES ($1, $2, 'TTFE Drill CLI App', $3, $4, $5, $6)`,
    [
      currentWorkspaceId,
      currentUserId,
      clientId,
      sha256Hex(clientSecret),
      ['http://127.0.0.1/callback'],
      ['documents:read', 'documents:write', 'webhooks:manage'],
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

function extractHiddenInput(html, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = html.match(new RegExp(`name="${escaped}" value="([^"]*)"`));
  return match?.[1] ?? '';
}

function startWebhookListener() {
  const deliveries = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const delivery = {
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString('utf8'),
        receivedAt: Date.now(),
      };
      deliveries.push(delivery);
      for (const waiter of [...waiters]) waiter(delivery);
      res.statusCode = 202;
      res.end('accepted');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Webhook listener did not bind to a TCP port');
      }
      resolve({
        server,
        url: `http://127.0.0.1:${address.port}/ship-webhook`,
        waitFor(predicate, timeoutMs) {
          const existing = deliveries.find(predicate);
          if (existing) return Promise.resolve(existing);

          return new Promise((resolveDelivery, reject) => {
            const timeout = setTimeout(() => {
              const index = waiters.indexOf(onDelivery);
              if (index >= 0) waiters.splice(index, 1);
              reject(new Error('Timed out waiting for webhook delivery'));
            }, timeoutMs);
            const onDelivery = (delivery) => {
              if (!predicate(delivery)) return;
              clearTimeout(timeout);
              const index = waiters.indexOf(onDelivery);
              if (index >= 0) waiters.splice(index, 1);
              resolveDelivery(delivery);
            };
            waiters.push(onDelivery);
          });
        },
      });
    });
  });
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
         AND email LIKE 'ttfe-%@ship.local'`,
      [currentUserId, currentUserEmail],
    );
  }
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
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

async function runCommand(commandName, args, options = {}) {
  const child = spawn(commandName, args, {
    cwd: process.cwd(),
    env: options.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = await waitForChild(child, { redact: options.redact ?? false });
  if (result.code !== 0) {
    throw new Error(`${commandName} ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

function waitForChild(child, options = {}) {
  let stdout = '';
  let stderr = '';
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
  return new Promise((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
