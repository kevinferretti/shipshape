import { describe, expect, it } from 'vitest';
import {
  generateOAuthClientSecret,
  hashOAuthClientSecret,
  isCurrentOAuthClientSecretHash,
  legacySha256OAuthClientSecretHash,
  normalizeRedirectUri,
  normalizeRedirectUris,
  verifyOAuthClientSecret,
} from './oauth-apps.js';

describe('OAuth app service', () => {
  it('hashes client secrets into a versioned bcrypt verifier without returning the raw value', async () => {
    const { rawSecret, secretHash } = generateOAuthClientSecret();

    expect(rawSecret).toMatch(/^ship_oas_/);
    expect(isCurrentOAuthClientSecretHash(secretHash)).toBe(true);
    expect(secretHash).not.toBe(rawSecret);

    await expect(verifyOAuthClientSecret(rawSecret, secretHash)).resolves.toEqual({
      valid: true,
      needsRehash: false,
    });
    await expect(verifyOAuthClientSecret('wrong-secret', secretHash)).resolves.toEqual({
      valid: false,
      needsRehash: false,
    });
    expect(hashOAuthClientSecret(rawSecret)).not.toBe(secretHash);
  });

  it('verifies legacy sha256 client secret hashes and marks them for rehash', async () => {
    const legacyHash = legacySha256OAuthClientSecretHash('legacy-secret');

    await expect(verifyOAuthClientSecret('legacy-secret', legacyHash)).resolves.toEqual({
      valid: true,
      needsRehash: true,
    });
    await expect(verifyOAuthClientSecret('wrong-secret', legacyHash)).resolves.toEqual({
      valid: false,
      needsRehash: false,
    });
  });

  it('normalizes HTTPS redirect URIs for exact matching', () => {
    expect(normalizeRedirectUri('https://Example.COM:443/oauth/callback?next=%2Fdocs')).toBe(
      'https://example.com/oauth/callback?next=%2Fdocs'
    );
  });

  it('requires HTTPS outside local development and test localhost callbacks', () => {
    expect(() => normalizeRedirectUri('http://example.com/callback', 'production')).toThrow(
      /HTTPS/
    );

    expect(normalizeRedirectUri('http://localhost:5173/callback', 'test')).toBe(
      'http://localhost:5173/callback'
    );
  });

  it('rejects fragments and duplicate normalized redirect URIs', () => {
    expect(() => normalizeRedirectUri('https://example.com/callback#token')).toThrow(/fragment/);
    expect(() =>
      normalizeRedirectUris([
        'https://Example.com:443/callback',
        'https://example.com/callback',
      ])
    ).toThrow(/unique/);
  });
});
