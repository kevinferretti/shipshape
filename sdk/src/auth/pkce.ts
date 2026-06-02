export type PkcePair = {
  verifier: string;
  challenge: string;
};

export async function createPkcePair(codeVerifier?: string): Promise<PkcePair> {
  const verifier = codeVerifier ?? randomBase64Url(32);
  return {
    verifier,
    challenge: await createPkceChallenge(verifier),
  };
}

export async function createPkceChallenge(verifier: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('ShipClient.authorizationCodeFlow requires crypto.subtle for PKCE S256.');
  }

  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

export function randomBase64Url(byteLength = 32): string {
  const cryptoImpl = globalThis.crypto;
  if (!cryptoImpl?.getRandomValues) {
    throw new Error('ShipClient.authorizationCodeFlow requires crypto.getRandomValues for PKCE.');
  }

  const bytes = new Uint8Array(byteLength);
  cryptoImpl.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

function base64UrlEncode(bytes: Uint8Array): string {
  if (typeof btoa === 'function') {
    let binary = '';
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }

    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
  }

  return Buffer.from(bytes).toString('base64url');
}
