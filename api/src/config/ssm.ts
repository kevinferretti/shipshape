/**
 * SSM Parameter Store - Application Configuration
 *
 * This file loads application configuration from AWS SSM Parameter Store.
 *
 * Secrets Storage:
 * ─────────────────
 * SSM Parameter Store (/ship/{env}/):
 *   - DATABASE_URL, SESSION_SECRET, CORS_ORIGIN, CDN_DOMAIN, APP_BASE_URL
 *   - WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY
 *   - S3_UPLOADS_BUCKET
 *   - OPENAI_API_KEY and FleetGraph/LangSmith configuration
 *   - Application config that changes per environment
 *   - CAIA OAuth credentials (CAIA_ISSUER_URL, CAIA_CLIENT_ID, etc.)
 */
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';

// Lazy-initialized client to avoid keeping Node.js alive during import tests
let _client: SSMClient | null = null;

function getClient(): SSMClient {
  if (!_client) {
    _client = new SSMClient({ region: process.env.AWS_REGION || 'us-east-1' });
  }
  return _client;
}

export async function getSSMSecret(name: string): Promise<string> {
  const command = new GetParameterCommand({
    Name: name,
    WithDecryption: true,
  });

  const response = await getClient().send(command);
  if (!response.Parameter?.Value) {
    throw new Error(`SSM parameter ${name} not found`);
  }
  return response.Parameter.Value;
}

async function getOptionalSSMSecret(name: string): Promise<string | undefined> {
  try {
    return await getSSMSecret(name);
  } catch (error) {
    console.warn(
      `Optional SSM parameter ${name} not loaded:`,
      error instanceof Error ? error.message : error,
    );
    return undefined;
  }
}

const requiredProductionConfigNames = [
  'DATABASE_URL',
  'SESSION_SECRET',
  'CORS_ORIGIN',
  'CDN_DOMAIN',
  'APP_BASE_URL',
  'WEBHOOK_SIGNING_SECRET_ENCRYPTION_KEY',
] as const;

const optionalProductionConfigNames = [
  'S3_UPLOADS_BUCKET',
  'OPENAI_API_KEY',
  'FLEETGRAPH_OPENAI_MODEL',
  'FLEETGRAPH_SCHEDULER_ENABLED',
  'FLEETGRAPH_POLL_INTERVAL_MS',
  'FLEETGRAPH_STALE_ISSUE_HOURS',
  'FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED',
  'FLEETGRAPH_PUBLIC_API_BASE_URL',
  'LANGSMITH_TRACING',
  'LANGSMITH_API_KEY',
  'LANGSMITH_PROJECT',
] as const;

export async function loadProductionSecrets(): Promise<void> {
  if (process.env.NODE_ENV !== 'production') {
    return; // Use .env files for local dev
  }

  if (isSsmSecretsLoadingDisabled()) {
    return;
  }

  const environment = process.env.ENVIRONMENT || 'prod';
  const basePath = process.env.SSM_PARAMETER_PREFIX || `/ship/${environment}`;

  console.log(`Loading secrets from SSM path: ${basePath}`);

  const requiredValues = await Promise.all(
    requiredProductionConfigNames.map((name) => getSSMSecret(`${basePath}/${name}`))
  );
  requiredProductionConfigNames.forEach((name, index) => {
    process.env[name] = requiredValues[index];
  });

  const optionalEntries = await Promise.all(
    optionalProductionConfigNames.map(async (name) => ({
      name,
      value: await getOptionalSSMSecret(`${basePath}/${name}`),
    }))
  );

  const loadedOptionalNames: string[] = [];
  for (const { name, value } of optionalEntries) {
    if (value) {
      process.env[name] = value;
      loadedOptionalNames.push(name);
    }
  }

  console.log('Secrets loaded from SSM Parameter Store');
  console.log(`CORS_ORIGIN: ${process.env.CORS_ORIGIN}`);
  console.log(`CDN_DOMAIN: ${process.env.CDN_DOMAIN}`);
  console.log(`APP_BASE_URL: ${process.env.APP_BASE_URL}`);
  if (loadedOptionalNames.length > 0) {
    console.log(`Optional SSM config loaded: ${loadedOptionalNames.join(', ')}`);
  }
}

function isSsmSecretsLoadingDisabled(): boolean {
  return ['0', 'false', 'no', 'off'].includes(
    (process.env.LOAD_SECRETS_FROM_SSM ?? '').trim().toLowerCase(),
  );
}
