import {
  ShipApiError,
  ShipHttpError,
  ShipNetworkError,
  ShipClient,
  verifyWebhook,
} from '@ship/sdk';
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import { FileTokenStore } from './tokenStore.js';

type LoginArgs = {
  baseUrl: string;
  clientId: string;
  scopes: string[];
};

type DocsArgs = {
  baseUrl: string;
};

type DocsListArgs = DocsArgs & {
  limit?: number;
  cursor?: string;
};

type DocsGetArgs = DocsArgs & {
  id: string;
};

type DocsCreateArgs = DocsArgs & {
  title: string;
};

type WebhooksArgs = {
  baseUrl: string;
};

type WebhooksTailArgs = WebhooksArgs & {
  mode: 'listen' | 'delivery-log';
  deliveryLogFlags: string[];
  limit: number;
  pollIntervalMs: number;
  timeoutMs: number;
  once: boolean;
  ignoreExisting: boolean;
  afterAttemptedAt?: number;
  listenHost: string;
  listenPort: number;
  listenPath: string;
  targetUrl?: string;
  eventType: 'document.created';
  signingSecret?: string;
  readyFile?: string;
};

export async function runCli(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (command === 'login') {
    await login(parseLoginArgs(rest));
    return;
  }

  if (command === 'docs') {
    await docs(rest);
    return;
  }

  if (command === 'webhooks') {
    await webhooks(rest);
    return;
  }

  printUsage();
  if (command && command !== 'help' && command !== '--help' && command !== '-h') {
    throw new Error(`Unknown command: ${command}`);
  }
}

async function login(args: LoginArgs): Promise<void> {
  const tokenStore = new FileTokenStore();
  const client = await ShipClient.deviceLogin({
    baseUrl: args.baseUrl,
    clientId: args.clientId,
    scope: args.scopes,
    tokenStore,
    onVerificationRequired: (prompt) => {
      console.log(`Open ${prompt.verificationUriComplete}`);
      console.log(`Code: ${prompt.userCode}`);
    },
  });

  const me = await client.me();
  console.log(`Logged in as ${me.user.email}`);
}

async function docs(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;

  try {
    if (subcommand === 'ls') {
      const args = parseDocsListArgs(rest);
      const client = await createAuthenticatedClient(args.baseUrl);
      printJson(await client.documents.list({ limit: args.limit, cursor: args.cursor }));
      return;
    }

    if (subcommand === 'get') {
      const args = parseDocsGetArgs(rest);
      const client = await createAuthenticatedClient(args.baseUrl);
      printJson(await client.documents.get(args.id));
      return;
    }

    if (subcommand === 'create') {
      const args = parseDocsCreateArgs(rest);
      const client = await createAuthenticatedClient(args.baseUrl);
      printJson(await client.documents.create({ title: args.title }));
      return;
    }
  } catch (error) {
    throw formatCliError(error);
  }

  printUsage();
  if (subcommand && subcommand !== 'help' && subcommand !== '--help' && subcommand !== '-h') {
    throw new Error(`Unknown docs command: ${subcommand}`);
  }
}

async function webhooks(argv: string[]): Promise<void> {
  const [subcommand, ...rest] = argv;

  try {
    if (subcommand === 'tail') {
      const args = parseWebhooksTailArgs(rest);
      const client = await createAuthenticatedClient(args.baseUrl);
      if (args.mode === 'listen') {
        await tailSignedWebhookPayloads(client, args);
        return;
      }

      const printedStatuses = new Map<string, string>();
      const startedAt = Date.now();
      let printedAny = false;

      while (Date.now() - startedAt <= args.timeoutMs) {
        const deliveries = await client.webhooks.listDeliveries({ limit: args.limit });
        const ordered = [...deliveries.data].reverse();
        let printed = false;

        for (const delivery of ordered) {
          const attemptedAt = Date.parse(delivery.attempted_at);
          if (args.ignoreExisting && attemptedAt < startedAt) continue;
          if (args.afterAttemptedAt !== undefined && attemptedAt < args.afterAttemptedAt) continue;
          if (args.once && !isTerminalWebhookDeliveryStatus(delivery.status)) continue;
          if (printedStatuses.get(delivery.id) === delivery.status) continue;

          printJson(delivery);
          printedStatuses.set(delivery.id, delivery.status);
          printed = true;
          printedAny = true;
        }

        if (args.once && printed) {
          return;
        }

        if (args.once && Date.now() - startedAt >= args.timeoutMs) {
          break;
        }

        await sleep(args.pollIntervalMs);
      }
      if (args.once && !printedAny) {
        throw new Error(`No webhook delivery received within ${args.timeoutMs}ms.`);
      }
      return;
    }
  } catch (error) {
    throw formatCliError(error);
  }

  printUsage();
  if (subcommand && subcommand !== 'help' && subcommand !== '--help' && subcommand !== '-h') {
    throw new Error(`Unknown webhooks command: ${subcommand}`);
  }
}

async function tailSignedWebhookPayloads(
  client: ShipClient,
  args: WebhooksTailArgs,
): Promise<void> {
  const received = createDeferred<void>();
  let receivedAny = false;
  let signingSecret = args.signingSecret;
  let subscriptionId: string | undefined;
  let runError: unknown;
  let cleanupStarted = false;

  const cleanup = async (): Promise<unknown> => {
    if (cleanupStarted) return undefined;
    cleanupStarted = true;
    let cleanupError: unknown;
    if (subscriptionId) {
      try {
        await client.webhooks.delete(subscriptionId);
      } catch (error) {
        cleanupError = error;
      }
    }
    try {
      await closeServer(server);
    } catch (error) {
      cleanupError ??= error;
    }
    return cleanupError;
  };
  const cleanupAndExit = (exitCode: number): void => {
    void cleanup()
      .then((cleanupError) => {
        if (cleanupError) {
          const message =
            cleanupError instanceof Error ? cleanupError.message : 'unknown cleanup error';
          console.error(`Warning: failed to clean up webhook tail resources: ${message}`);
        }
      })
      .finally(() => {
        process.exit(exitCode);
      });
  };
  const onSigint = (): void => cleanupAndExit(130);
  const onSigterm = (): void => cleanupAndExit(143);

  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== args.listenPath) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const verified = Boolean(signingSecret && verifyWebhook(req.headers, rawBody, signingSecret));
      const idempotencyKey = headerValue(req.headers['ship-idempotency-key']);
      const eventType = headerValue(req.headers['ship-event']);
      const webhookSubscriptionId = headerValue(req.headers['ship-webhook-id']);
      const payload = parseJsonBody(rawBody);

      printJson({
        type: 'webhook.received',
        verification: {
          ok: verified,
          sdk_helper: 'verifyWebhook',
          checked: ['signature', 'timestamp'],
        },
        event_type: eventType || eventTypeFromPayload(payload),
        webhook_subscription_id: webhookSubscriptionId || subscriptionId,
        idempotency_key: idempotencyKey || idempotencyKeyFromPayload(payload),
        payload,
      });

      receivedAny = true;
      if (args.once) received.resolve();
      res.statusCode = verified ? 202 : 400;
      res.end(verified ? 'accepted' : 'signature verification failed');
    });
    req.on('error', (error) => {
      received.reject(error);
    });
  });

  try {
    process.once('SIGINT', onSigint);
    process.once('SIGTERM', onSigterm);
    const localUrl = await listen(server, args);
    if (!signingSecret) {
      const subscription = await client.webhooks.create({
        target_url: args.targetUrl ?? localUrl,
        event_types: [args.eventType],
      });
      signingSecret = subscription.signing_secret;
      subscriptionId = subscription.id;
    }
    if (args.readyFile) {
      await writeReadyFile(args.readyFile, {
        local_url: localUrl,
        target_url: args.targetUrl ?? localUrl,
        event_type: args.eventType,
        webhook_subscription_id: subscriptionId,
      });
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve, reject) => {
      timeoutHandle = setTimeout(() => {
        if (args.once || !receivedAny) {
          reject(new Error(`No signed webhook payload received within ${args.timeoutMs}ms.`));
          return;
        }
        resolve();
      }, args.timeoutMs);
    });
    try {
      await Promise.race([received.promise, timeout]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  } catch (error) {
    runError = error;
    throw error;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    const cleanupError = await cleanup();
    if (cleanupError) {
      if (!runError) throw cleanupError;
      const message =
        cleanupError instanceof Error ? cleanupError.message : 'unknown cleanup error';
      console.error(`Warning: failed to clean up webhook tail resources: ${message}`);
    }
  }

  if (args.once && !receivedAny) {
    throw new Error(`No signed webhook payload received within ${args.timeoutMs}ms.`);
  }
}

async function createAuthenticatedClient(baseUrl: string): Promise<ShipClient> {
  const tokenStore = new FileTokenStore();
  return ShipClient.fromTokenStore({
    baseUrl,
    clientId: process.env.SHIP_CLIENT_ID,
    tokenStore,
  });
}

function parseLoginArgs(argv: string[]): LoginArgs {
  const args: LoginArgs = {
    baseUrl: process.env.SHIP_BASE_URL ?? 'http://localhost:3000',
    clientId: process.env.SHIP_CLIENT_ID ?? '',
    scopes: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      args.baseUrl = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--client-id') {
      args.clientId = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--scope') {
      args.scopes.push(...requireValue(argv, index, arg).split(/\s+/).filter(Boolean));
      index += 1;
      continue;
    }

    throw new Error(`Unknown login option: ${arg ?? ''}`);
  }

  if (!args.clientId) {
    throw new Error('ship login requires --client-id or SHIP_CLIENT_ID');
  }

  return args;
}

function parseDocsListArgs(argv: string[]): DocsListArgs {
  const args: DocsListArgs = {
    baseUrl: process.env.SHIP_BASE_URL ?? 'http://localhost:3000',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      args.baseUrl = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--limit') {
      args.limit = parsePositiveInteger(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--cursor') {
      args.cursor = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    throw new Error(`Unknown docs ls option: ${arg ?? ''}`);
  }

  return args;
}

function parseDocsGetArgs(argv: string[]): DocsGetArgs {
  const { positional, baseUrl } = parseDocsCommandArgs(argv, 'docs get');
  const id = positional[0];
  if (positional.length !== 1 || !id) {
    throw new Error('ship docs get requires exactly one document id');
  }

  return {
    baseUrl,
    id,
  };
}

function parseDocsCreateArgs(argv: string[]): DocsCreateArgs {
  const args: DocsCreateArgs = {
    baseUrl: process.env.SHIP_BASE_URL ?? 'http://localhost:3000',
    title: '',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      args.baseUrl = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--title') {
      args.title = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    throw new Error(`Unknown docs create option: ${arg ?? ''}`);
  }

  if (!args.title.trim()) {
    throw new Error('ship docs create requires --title <title>');
  }

  return args;
}

function parseWebhooksTailArgs(argv: string[]): WebhooksTailArgs {
  const args: WebhooksTailArgs = {
    baseUrl: process.env.SHIP_BASE_URL ?? 'http://localhost:3000',
    mode: 'listen',
    deliveryLogFlags: [],
    limit: 20,
    pollIntervalMs: 1000,
    timeoutMs: 30000,
    once: false,
    ignoreExisting: false,
    listenHost: process.env.SHIP_WEBHOOK_TAIL_HOST ?? '127.0.0.1',
    listenPort: process.env.SHIP_WEBHOOK_TAIL_PORT
      ? parsePositiveInteger(process.env.SHIP_WEBHOOK_TAIL_PORT, 'SHIP_WEBHOOK_TAIL_PORT')
      : 0,
    listenPath: process.env.SHIP_WEBHOOK_TAIL_PATH ?? '/ship-webhook-tail',
    eventType: 'document.created',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      args.baseUrl = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--limit') {
      args.deliveryLogFlags.push(arg);
      args.limit = parsePositiveInteger(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--delivery-log') {
      args.mode = 'delivery-log';
      continue;
    }

    if (arg === '--poll-interval-ms') {
      args.deliveryLogFlags.push(arg);
      args.pollIntervalMs = parsePositiveInteger(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--timeout-ms') {
      args.timeoutMs = parsePositiveInteger(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--once') {
      args.once = true;
      continue;
    }

    if (arg === '--ignore-existing') {
      args.deliveryLogFlags.push(arg);
      args.ignoreExisting = true;
      continue;
    }

    if (arg === '--after-attempted-at') {
      args.deliveryLogFlags.push(arg);
      args.afterAttemptedAt = parseDateTime(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--listen-host') {
      args.listenHost = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--listen-port') {
      args.listenPort = parseNonNegativeInteger(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    if (arg === '--listen-path') {
      args.listenPath = normalizeListenPath(requireValue(argv, index, arg));
      index += 1;
      continue;
    }

    if (arg === '--target-url') {
      args.targetUrl = normalizeTargetUrl(requireValue(argv, index, arg));
      index += 1;
      continue;
    }

    if (arg === '--signing-secret') {
      args.signingSecret = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg === '--ready-file') {
      args.readyFile = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    throw new Error(`Unknown webhooks tail option: ${arg ?? ''}`);
  }

  if (args.mode === 'listen' && args.deliveryLogFlags.length > 0) {
    throw new Error(
      `${args.deliveryLogFlags.join(', ')} only ${args.deliveryLogFlags.length === 1 ? 'works' : 'work'} with ship webhooks tail --delivery-log.`,
    );
  }

  return args;
}

function parseDocsCommandArgs(
  argv: string[],
  commandName: string,
): { baseUrl: string; positional: string[] } {
  const positional: string[] = [];
  let baseUrl = process.env.SHIP_BASE_URL ?? 'http://localhost:3000';

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--base-url') {
      baseUrl = requireValue(argv, index, arg);
      index += 1;
      continue;
    }

    if (arg?.startsWith('--')) {
      throw new Error(`Unknown ${commandName} option: ${arg}`);
    }

    if (arg) {
      positional.push(arg);
    }
  }

  return { baseUrl, positional };
}

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }

  return value;
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }

  return parsed;
}

function parseNonNegativeInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${flag} requires a non-negative integer`);
  }

  return parsed;
}

function normalizeListenPath(value: string): string {
  if (!value.startsWith('/')) {
    throw new Error('--listen-path must start with /');
  }
  return value;
}

function normalizeTargetUrl(value: string): string {
  const parsed = new URL(value);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--target-url must be an http or https URL');
  }
  return parsed.toString();
}

function parseDateTime(value: string, flag: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flag} requires an ISO timestamp`);
  }

  return parsed;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function writeReadyFile(
  path: string,
  payload: {
    local_url: string;
    target_url: string;
    event_type: string;
    webhook_subscription_id?: string;
  },
): Promise<void> {
  await writeFile(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function listen(server: http.Server, args: WebhooksTailArgs): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(args.listenPort, args.listenHost, () => {
      server.off('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Webhook tail listener did not bind to a TCP port.'));
        return;
      }
      resolve(`http://${args.listenHost}:${address.port}${args.listenPath}`);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const forceClose = setTimeout(() => {
      server.closeAllConnections?.();
      server.closeIdleConnections?.();
    }, 250);
    const fallback = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve();
    }, 2_000);

    server.close((error) => {
      if (settled) return;
      settled = true;
      clearTimeout(forceClose);
      clearTimeout(fallback);
      if (error) reject(error);
      else resolve();
    });
    server.closeIdleConnections?.();
  });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function parseJsonBody(rawBody: Buffer): unknown {
  try {
    return JSON.parse(rawBody.toString('utf8'));
  } catch {
    return rawBody.toString('utf8');
  }
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function eventTypeFromPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  return typeof payload.type === 'string' ? payload.type : undefined;
}

function idempotencyKeyFromPayload(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  return typeof payload.id === 'string' ? payload.id : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTerminalWebhookDeliveryStatus(status: string): boolean {
  return status === 'success' || status === 'failed' || status === 'dlq';
}

function formatCliError(error: unknown): Error {
  if (error instanceof ShipApiError) {
    const requestSuffix = ` (request_id: ${error.requestId})`;
    if (isAuthApiErrorCode(error.code)) {
      return new Error(
        `Authentication failed: ${error.message}. Run \`ship login\` to refresh access.${requestSuffix}`,
      );
    }

    if (error.code === 'forbidden') {
      return new Error(`Authorization failed: ${error.message}${requestSuffix}`);
    }

    return new Error(`Ship API error: ${error.message}${requestSuffix}`);
  }

  if (error instanceof ShipNetworkError) {
    return new Error('Unable to reach Ship API. Check SHIP_BASE_URL or --base-url.');
  }

  if (error instanceof ShipHttpError) {
    return new Error(error.message);
  }

  return error instanceof Error ? error : new Error('Ship CLI failed');
}

function isAuthApiErrorCode(code: ShipApiError['code']): boolean {
  return (
    code === 'unauthorized' ||
    code === 'missing_bearer' ||
    code === 'malformed_bearer' ||
    code === 'invalid_token' ||
    code === 'token_expired' ||
    code === 'invalid_grant'
  );
}

function printUsage(): void {
  console.log('Usage:');
  console.log('  ship login --client-id <client_id> [--base-url <url>] [--scope <scope>]');
  console.log('  ship docs ls [--base-url <url>] [--limit <n>] [--cursor <cursor>]');
  console.log('  ship docs get <id> [--base-url <url>]');
  console.log('  ship docs create --title <title> [--base-url <url>]');
  console.log(
    '  ship webhooks tail [--base-url <url>] [--once] [--listen-host <host>] [--listen-port <port>] [--listen-path <path>] [--target-url <url>] [--signing-secret <secret>] [--ready-file <path>] [--timeout-ms <ms>]',
  );
  console.log(
    '  ship webhooks tail --delivery-log [--base-url <url>] [--limit <n>] [--once] [--ignore-existing] [--after-attempted-at <iso>] [--timeout-ms <ms>] [--poll-interval-ms <ms>]',
  );
}
