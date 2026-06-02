import crypto from 'crypto';

export type GeneratedOAuthSecret = {
  rawSecret: string;
  secretHash: string;
};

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
  return crypto.createHash('sha256').update(secret).digest('hex');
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
