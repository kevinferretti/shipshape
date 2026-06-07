#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repoRoot = new URL('..', import.meta.url).pathname;
const pnpmBin = process.env.SHIP_PNPM_BIN ?? 'pnpm';
const tempRoot = await mkdtemp(join(normalizedTmpdir(), 'ship-sdk-external-'));
const packDir = join(tempRoot, 'pack');
const projectDir = join(tempRoot, 'consumer');

try {
  await run(pnpmBin, ['--filter', '@ship/sdk', 'build'], { cwd: repoRoot });
  await run(pnpmBin, ['--filter', '@ship/cli', 'build'], { cwd: repoRoot });
  await mkdir(packDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  await run(pnpmBin, ['pack', '--pack-destination', packDir], {
    cwd: join(repoRoot, 'sdk'),
  });
  await run(pnpmBin, ['pack', '--pack-destination', packDir], {
    cwd: join(repoRoot, 'integrations', 'cli'),
  });

  const tarballs = await readdir(packDir);
  const sdkTarball = tarballs.find(
    (entry) => entry.startsWith('ship-sdk-') && entry.endsWith('.tgz'),
  );
  const cliTarball = tarballs.find(
    (entry) => entry.startsWith('ship-cli-') && entry.endsWith('.tgz'),
  );
  if (!sdkTarball) {
    throw new Error('SDK pack did not produce a .tgz file');
  }
  if (!cliTarball) {
    throw new Error('CLI pack did not produce a .tgz file');
  }

  await writeFile(
    join(projectDir, 'package.json'),
    JSON.stringify(
      {
        name: 'ship-sdk-external-consumer',
        version: '0.0.0',
        private: true,
        type: 'module',
        pnpm: {
          overrides: {
            '@ship/sdk': `file:${join(packDir, sdkTarball)}`,
          },
        },
      },
      null,
      2,
    ),
  );
  await writeFile(join(projectDir, 'pnpm-workspace.yaml'), 'packages: []\n');

  await run(
    pnpmBin,
    ['add', join(packDir, sdkTarball), join(packDir, cliTarball), '--ignore-scripts'],
    { cwd: projectDir },
  );
  await run(pnpmBin, ['exec', 'ship', '--help'], { cwd: projectDir });

  await writeFile(
    join(projectDir, 'runtime-smoke.mjs'),
    `
import { ShipClient, SUPPORTED_WEBHOOK_EVENT_TYPES } from '@ship/sdk';

const expectedMe = {
  app: { id: 'app-id', clientId: 'client-id', name: 'Test app' },
  user: { id: 'user-id', email: 'user@example.com', name: 'Test User' },
  workspace: { id: 'workspace-id', name: 'Test Workspace', role: 'admin' },
  scopes: ['documents:read'],
  token_id: 'token-id',
  request_id: 'request-id',
};

const client = new ShipClient({
  baseUrl: 'http://ship.local',
  token: 'test-token',
  fetch: async (url, init) => {
    if (String(url) !== 'http://ship.local/api/v1/me') {
      throw new Error('Unexpected SDK URL: ' + String(url));
    }
    if (init?.headers?.Authorization !== 'Bearer test-token') {
      throw new Error('SDK did not send bearer auth');
    }
    return new Response(JSON.stringify(expectedMe), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  },
});

const me = await client.me();
if (me.user.email !== expectedMe.user.email) {
  throw new Error('SDK me() response did not round-trip');
}
if (!SUPPORTED_WEBHOOK_EVENT_TYPES.includes('document.created')) {
  throw new Error('SDK webhook event exports are missing');
}
`,
  );

  await run('node', ['runtime-smoke.mjs'], { cwd: projectDir });

  await writeFile(
    join(projectDir, 'type-smoke.ts'),
    `
import { ShipClient, SUPPORTED_WEBHOOK_EVENT_TYPES, verifyWebhook, type ShipMe, type WebhookEventType, type WebhookPayload } from '@ship/sdk';

const eventType: WebhookEventType = SUPPORTED_WEBHOOK_EVENT_TYPES[0];
const client = new ShipClient({ baseUrl: 'http://ship.local', token: 'test-token' });
const mePromise: Promise<ShipMe> = client.me();
const webhookPayload: WebhookPayload = new Uint8Array();
const webhookVerified: boolean = verifyWebhook({ 'ship-signature': 't=1,v1=0000000000000000000000000000000000000000000000000000000000000000' }, webhookPayload, 'secret');

void eventType;
void mePromise;
void webhookVerified;
`,
  );

  await run(
    join(repoRoot, 'node_modules/.bin/tsc'),
    [
      '--noEmit',
      '--strict',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--lib',
      'ES2022,DOM',
      'type-smoke.ts',
    ],
    {
      cwd: projectDir,
    },
  );

  console.log(
    `External SDK and CLI install smoke passed: ${join(packDir, sdkTarball)} ${join(packDir, cliTarball)}`,
  );
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

async function run(command, args, options = {}) {
  const result = await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, TMPDIR: normalizedTmpdir() },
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
    child.on('error', (error) => {
      resolve({ code: 1, stdout, stderr: error.message });
    });
  });

  if (result.code !== 0) {
    throw new Error(
      [
        `${command} ${args.join(' ')} failed with exit code ${result.code}`,
        result.stdout.trim(),
        result.stderr.trim(),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  return result;
}

function normalizedTmpdir() {
  return tmpdir().replace(/^"|"$/g, '');
}
