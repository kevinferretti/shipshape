import { describe, expect, it } from 'vitest';
import {
  generateOAuthClientSecret,
  hashOAuthClientSecret,
  normalizeRedirectUri,
  normalizeRedirectUris,
} from './oauth-apps.js';

describe('OAuth app service', () => {
  it('hashes client secrets without returning the raw value as the hash', () => {
    const { rawSecret, secretHash } = generateOAuthClientSecret();

    expect(rawSecret).toMatch(/^ship_oas_/);
    expect(secretHash).toHaveLength(64);
    expect(secretHash).toMatch(/^[a-f0-9]+$/);
    expect(secretHash).not.toBe(rawSecret);
    expect(hashOAuthClientSecret(rawSecret)).toBe(secretHash);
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
