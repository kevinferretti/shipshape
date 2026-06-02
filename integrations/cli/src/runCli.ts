import { ShipClient } from '@ship/sdk';
import { FileTokenStore } from './tokenStore.js';

type LoginArgs = {
  baseUrl: string;
  clientId: string;
  scopes: string[];
};

export async function runCli(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;

  if (command === 'login') {
    await login(parseLoginArgs(rest));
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

function requireValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }

  return value;
}

function printUsage(): void {
  console.log('Usage: ship login --client-id <client_id> [--base-url <url>] [--scope <scope>]');
}
