/**
 * CAIA credential storage service
 *
 * Provides secure storage and retrieval of CAIA OAuth credentials. Production
 * defaults to AWS Secrets Manager, while container-native deployments can set
 * CAIA_CREDENTIALS_BACKEND=env to read CAIA_* environment variables instead.
 *
 * Secret path convention: /ship/{env}/secret-name
 * Environment determined by process.env.ENVIRONMENT (defaults to 'prod')
 */

import {
  SecretsManagerClient,
  GetSecretValueCommand,
  PutSecretValueCommand,
  CreateSecretCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-secrets-manager';

// Lazy-initialized client to avoid keeping Node.js alive during import tests
let _client: SecretsManagerClient | null = null;

function getClient(): SecretsManagerClient {
  if (!_client) {
    _client = new SecretsManagerClient({
      region: process.env.AWS_REGION || 'us-east-1',
    });
  }
  return _client;
}

/**
 * Get the environment-specific base path for secrets
 */
function getBasePath(): string {
  const environment = process.env.ENVIRONMENT || 'prod';
  return `/ship/${environment}`;
}

type CAIACredentialsBackend = 'aws-secrets-manager' | 'env' | 'disabled';

function getCredentialsBackend(): CAIACredentialsBackend {
  const configured = (process.env.CAIA_CREDENTIALS_BACKEND || '').trim().toLowerCase();
  if (configured === 'aws' || configured === 'aws-secrets-manager') return 'aws-secrets-manager';
  if (configured === 'env' || configured === 'environment') return 'env';
  if (configured === '0' || configured === 'false' || configured === 'off' || configured === 'disabled') {
    return 'disabled';
  }

  const ssmDisabled = ['0', 'false', 'no', 'off'].includes(
    (process.env.LOAD_SECRETS_FROM_SSM ?? '').trim().toLowerCase(),
  );
  if (process.env.NODE_ENV !== 'production' || ssmDisabled) return 'env';

  return 'aws-secrets-manager';
}

/**
 * CAIA OAuth credentials structure
 */
export interface CAIACredentials {
  issuer_url: string;
  client_id: string;
  client_secret: string;
}

/**
 * Result of credential fetch - includes metadata about the fetch
 */
export interface CAIACredentialsResult {
  credentials: CAIACredentials | null;
  configured: boolean;
  error?: string;
}

/**
 * Get CAIA OAuth credentials from Secrets Manager
 *
 * Returns null credentials if:
 * - Secret doesn't exist (will be created as empty)
 * - Secret exists but is empty/incomplete
 * - Secrets Manager is unreachable (fail closed)
 */
export async function getCAIACredentials(): Promise<CAIACredentialsResult> {
  const backend = getCredentialsBackend();
  if (backend === 'disabled') {
    return { credentials: null, configured: false };
  }
  if (backend === 'env') {
    return getEnvCAIACredentials();
  }

  const secretName = `${getBasePath()}/caia-credentials`;
  console.log(`[SecretsManager] Fetching CAIA credentials from: ${secretName}`);

  try {
    const command = new GetSecretValueCommand({ SecretId: secretName });
    const response = await getClient().send(command);

    if (!response.SecretString) {
      console.log('[SecretsManager] Secret exists but has no value');
      return { credentials: null, configured: false };
    }

    const parsed = JSON.parse(response.SecretString) as Partial<CAIACredentials>;

    // Check if all required fields are present and non-empty
    if (!parsed.issuer_url || !parsed.client_id || !parsed.client_secret) {
      console.log('[SecretsManager] Secret exists but is incomplete:', {
        hasIssuerUrl: !!parsed.issuer_url,
        hasClientId: !!parsed.client_id,
        hasClientSecret: !!parsed.client_secret,
      });
      return { credentials: null, configured: false };
    }

    console.log('[SecretsManager] Credentials loaded successfully:', {
      issuerUrl: parsed.issuer_url,
      clientId: parsed.client_id,
      hasSecret: true,
    });
    return {
      credentials: {
        issuer_url: parsed.issuer_url,
        client_id: parsed.client_id,
        client_secret: parsed.client_secret,
      },
      configured: true,
    };
  } catch (err) {
    if (err instanceof ResourceNotFoundException) {
      // Secret doesn't exist - create empty placeholder
      console.log(`[SecretsManager] Secret not found, creating placeholder: ${secretName}`);
      await ensureSecretExists(secretName);
      return { credentials: null, configured: false };
    }

    // Secrets Manager failure - fail closed
    console.error('[SecretsManager] Failed to fetch CAIA credentials:', err);
    return {
      credentials: null,
      configured: false,
      error: err instanceof Error ? err.message : 'Unknown error fetching credentials',
    };
  }
}

/**
 * Save CAIA OAuth credentials to Secrets Manager
 *
 * @throws Error if save fails
 */
export async function saveCAIACredentials(credentials: CAIACredentials): Promise<void> {
  if (getCredentialsBackend() !== 'aws-secrets-manager') {
    throw new Error('CAIA credential persistence is disabled unless CAIA_CREDENTIALS_BACKEND=aws-secrets-manager');
  }

  const secretName = `${getBasePath()}/caia-credentials`;
  const secretValue = JSON.stringify(credentials);

  console.log(`[SecretsManager] Saving CAIA credentials to: ${secretName}`);
  console.log(`[SecretsManager]   Issuer URL: ${credentials.issuer_url}`);
  console.log(`[SecretsManager]   Client ID: ${credentials.client_id}`);
  console.log(`[SecretsManager]   Secret length: ${credentials.client_secret?.length || 0} chars`);

  try {
    const command = new PutSecretValueCommand({
      SecretId: secretName,
      SecretString: secretValue,
    });
    await getClient().send(command);
    console.log('[SecretsManager] Credentials saved successfully (updated existing secret)');
  } catch (err) {
    if (err instanceof ResourceNotFoundException) {
      // Secret doesn't exist yet - create it
      console.log('[SecretsManager] Secret not found, creating new secret...');
      const createCommand = new CreateSecretCommand({
        Name: secretName,
        SecretString: secretValue,
        Description: 'CAIA OAuth credentials for PIV authentication',
      });
      await getClient().send(createCommand);
      console.log('[SecretsManager] New secret created successfully');
      return;
    }
    console.error('[SecretsManager] Failed to save credentials:', err);
    throw err;
  }
}

/**
 * Ensure the CAIA credentials secret exists (create empty if missing)
 * Called during bootstrap to ensure admin UI can save credentials
 */
async function ensureSecretExists(secretName: string): Promise<void> {
  try {
    const createCommand = new CreateSecretCommand({
      Name: secretName,
      SecretString: JSON.stringify({}),
      Description: 'CAIA OAuth credentials for PIV authentication',
    });
    await getClient().send(createCommand);
    console.log(`Created empty secret: ${secretName}`);
  } catch (err) {
    // Ignore if secret already exists (race condition)
    const awsErr = err as { name?: string };
    if (awsErr.name === 'ResourceExistsException') {
      return;
    }
    console.error('Failed to create CAIA credentials secret:', err);
    // Don't throw - this is a bootstrap operation
  }
}

/**
 * Get the secret path for CAIA credentials (for display in admin UI)
 */
export function getCAIASecretPath(): string {
  const backend = getCredentialsBackend();
  if (backend === 'env') {
    return 'CAIA_ISSUER_URL, CAIA_CLIENT_ID, and CAIA_CLIENT_SECRET environment variables';
  }
  if (backend === 'disabled') {
    return 'CAIA credential storage disabled';
  }
  return `${getBasePath()}/caia-credentials`;
}

function getEnvCAIACredentials(): CAIACredentialsResult {
  const credentials = {
    issuer_url: process.env.CAIA_ISSUER_URL || '',
    client_id: process.env.CAIA_CLIENT_ID || '',
    client_secret: process.env.CAIA_CLIENT_SECRET || '',
  };

  if (!credentials.issuer_url || !credentials.client_id || !credentials.client_secret) {
    return { credentials: null, configured: false };
  }

  return { credentials, configured: true };
}

/**
 * Compare two credential objects and return which fields changed
 * Used for audit logging
 */
export function getChangedFields(
  oldCreds: Partial<CAIACredentials> | null,
  newCreds: CAIACredentials
): string[] {
  const changed: string[] = [];

  if (!oldCreds) {
    // All fields are new
    return ['issuer_url', 'client_id', 'client_secret'];
  }

  if (oldCreds.issuer_url !== newCreds.issuer_url) {
    changed.push('issuer_url');
  }
  if (oldCreds.client_id !== newCreds.client_id) {
    changed.push('client_id');
  }
  if (oldCreds.client_secret !== newCreds.client_secret) {
    changed.push('client_secret');
  }

  return changed;
}
