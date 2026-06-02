import {
  ShipApiError,
  ShipHttpError,
  ShipNetworkError,
  ShipClient,
} from '@ship/sdk';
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
  limit: number;
  pollIntervalMs: number;
  timeoutMs: number;
  once: boolean;
  ignoreExisting: boolean;
  afterAttemptedAt?: number;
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

async function createAuthenticatedClient(baseUrl: string): Promise<ShipClient> {
  const tokenStore = new FileTokenStore();
  const tokens = await tokenStore.load();
  if (!tokens?.accessToken) {
    throw new Error('No Ship auth token found. Run `ship login` first.');
  }

  return new ShipClient({
    baseUrl,
    token: tokens.accessToken,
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
    limit: 20,
    pollIntervalMs: 1000,
    timeoutMs: 30000,
    once: false,
    ignoreExisting: false,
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

    if (arg === '--poll-interval-ms') {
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
      args.ignoreExisting = true;
      continue;
    }

    if (arg === '--after-attempted-at') {
      args.afterAttemptedAt = parseDateTime(requireValue(argv, index, arg), arg);
      index += 1;
      continue;
    }

    throw new Error(`Unknown webhooks tail option: ${arg ?? ''}`);
  }

  return args;
}

function parseDocsCommandArgs(argv: string[], commandName: string): { baseUrl: string; positional: string[] } {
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

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isTerminalWebhookDeliveryStatus(status: string): boolean {
  return status === 'success' || status === 'failed' || status === 'dlq';
}

function formatCliError(error: unknown): Error {
  if (error instanceof ShipApiError) {
    const requestSuffix = ` (request_id: ${error.requestId})`;
    if (isAuthApiErrorCode(error.code)) {
      return new Error(`Authentication failed: ${error.message}. Run \`ship login\` to refresh access.${requestSuffix}`);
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
  return code === 'unauthorized'
    || code === 'missing_bearer'
    || code === 'malformed_bearer'
    || code === 'invalid_token'
    || code === 'token_expired'
    || code === 'invalid_grant';
}

function printUsage(): void {
  console.log('Usage:');
  console.log('  ship login --client-id <client_id> [--base-url <url>] [--scope <scope>]');
  console.log('  ship docs ls [--base-url <url>] [--limit <n>] [--cursor <cursor>]');
  console.log('  ship docs get <id> [--base-url <url>]');
  console.log('  ship docs create --title <title> [--base-url <url>]');
  console.log('  ship webhooks tail [--base-url <url>] [--limit <n>] [--once] [--ignore-existing] [--after-attempted-at <iso>] [--timeout-ms <ms>] [--poll-interval-ms <ms>]');
}
