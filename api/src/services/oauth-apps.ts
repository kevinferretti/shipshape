import crypto from 'crypto';
import bcrypt from 'bcryptjs';

export type GeneratedOAuthSecret = {
  rawSecret: string;
  secretHash: string;
};

export type OAuthClientSecretVerification = {
  valid: boolean;
  needsRehash: boolean;
};

const OAUTH_CLIENT_SECRET_HASH_PREFIX = 'oauth-client-secret:bcrypt:v1:';
const OAUTH_CLIENT_SECRET_BCRYPT_ROUNDS = 12;
const LEGACY_SHA256_HASH_PATTERN = /^[a-f0-9]{64}$/;

export function generateOAuthClientId(): string {
  return `ship_oac_${crypto.randomBytes(18).toString('base64url')}`;
}

export function generateOAuthClientSecret(): GeneratedOAuthSecret {
  const rawSecret = `ship_oas_${crypto.randomBytes(32).toString('base64url')}`;
  return {
    rawSecret,
    secretHash: hashOAuthClientSecret(rawSecret),
  };
}

export function hashOAuthClientSecret(secret: string): string {
  const bcryptHash = bcrypt.hashSync(secret, OAUTH_CLIENT_SECRET_BCRYPT_ROUNDS);
  return `${OAUTH_CLIENT_SECRET_HASH_PREFIX}${bcryptHash}`;
}

export async function verifyOAuthClientSecret(
  secret: string,
  storedHash: string,
): Promise<OAuthClientSecretVerification> {
  if (isCurrentOAuthClientSecretHash(storedHash)) {
    const bcryptHash = storedHash.slice(OAUTH_CLIENT_SECRET_HASH_PREFIX.length);
    return {
      valid: await bcrypt.compare(secret, bcryptHash),
      needsRehash: false,
    };
  }

  if (isLegacyOAuthClientSecretHash(storedHash)) {
    return verifyLegacyOAuthClientSecret(secret, storedHash);
  }

  return {
    valid: false,
    needsRehash: false,
  };
}

export function verifyOAuthClientSecretSync(
  secret: string,
  storedHash: string,
): OAuthClientSecretVerification {
  if (isCurrentOAuthClientSecretHash(storedHash)) {
    const bcryptHash = storedHash.slice(OAUTH_CLIENT_SECRET_HASH_PREFIX.length);
    return {
      valid: bcrypt.compareSync(secret, bcryptHash),
      needsRehash: false,
    };
  }

  if (isLegacyOAuthClientSecretHash(storedHash)) {
    return verifyLegacyOAuthClientSecret(secret, storedHash);
  }

  return {
    valid: false,
    needsRehash: false,
  };
}

export function isCurrentOAuthClientSecretHash(storedHash: string): boolean {
  return storedHash.startsWith(OAUTH_CLIENT_SECRET_HASH_PREFIX);
}

export function isLegacyOAuthClientSecretHash(storedHash: string): boolean {
  return LEGACY_SHA256_HASH_PATTERN.test(storedHash);
}

export function legacySha256OAuthClientSecretHash(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function timingSafeEqualHex(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');

  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function verifyLegacyOAuthClientSecret(
  secret: string,
  storedHash: string,
): OAuthClientSecretVerification {
  const valid = timingSafeEqualHex(legacySha256OAuthClientSecretHash(secret), storedHash);
  return {
    valid,
    needsRehash: valid,
  };
}

export function normalizeRedirectUris(
  redirectUris: string[],
  environment: string | undefined = process.env.NODE_ENV
): string[] {
  const normalizedUris = redirectUris.map(uri => normalizeRedirectUri(uri, environment));
  const uniqueUris = [...new Set(normalizedUris)];

  if (uniqueUris.length !== normalizedUris.length) {
    throw new Error('Redirect URIs must be unique after normalization');
  }

  return uniqueUris;
}

export function normalizeRedirectUri(
  redirectUri: string,
  environment: string | undefined = process.env.NODE_ENV
): string {
  let parsed: URL;

  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error('Redirect URI must be a valid absolute URL');
  }

  if (parsed.hash) {
    throw new Error('Redirect URI must not include a fragment');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Redirect URI must not include user info');
  }

  const isLocalhost = isLocalhostRedirectHost(parsed.hostname);
  const allowsLocalhostHttp = environment === 'development' || environment === 'test';

  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost && allowsLocalhostHttp)) {
    throw new Error('Redirect URI must use HTTPS unless localhost is used in development or test');
  }

  if (parsed.pathname === '') {
    parsed.pathname = '/';
  }

  return parsed.toString();
}

function isLocalhostRedirectHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}
