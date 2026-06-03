import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_WEBHOOK_EVENT_TYPES as SHARED_WEBHOOK_EVENT_TYPES } from '../../../shared/src/constants.ts';
import { SUPPORTED_WEBHOOK_EVENT_TYPES as SDK_WEBHOOK_EVENT_TYPES, verifyWebhook } from '../index.js';

const secret = 'whsec_test_secret';

describe('verifyWebhook', () => {
  const rawBody = JSON.stringify({ type: 'document.created', data: { id: 'doc-id' } });
  const timestamp = 1_767_225_600;

  it('accepts valid signatures from PRD-shaped headers', () => {
    expect(verifyWebhook(headersFor(rawBody, timestamp), rawBody, secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('accepts case-insensitive signature header names', () => {
    expect(verifyWebhook({ 'SHIP-SIGNATURE': signatureFor(rawBody, timestamp) }, rawBody, secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('accepts fetch-style header containers', () => {
    expect(verifyWebhook(new TestHeaders({ 'ship-signature': signatureFor(rawBody, timestamp) }), rawBody, secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('accepts the previous raw body and signature header argument order for compatibility', () => {
    expect(verifyWebhook(rawBody, signatureFor(rawBody, timestamp), secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('rejects tampered payloads', () => {
    expect(verifyWebhook(headersFor(rawBody, timestamp), `${rawBody} `, secret, {
      now: timestamp * 1000,
    })).toBe(false);
  });

  it('requires the exact raw body bytes used for signing', () => {
    const prettyBody = JSON.stringify({ type: 'document.created', data: { id: 'doc-id' } }, null, 2);
    expect(verifyWebhook(headersFor(prettyBody, timestamp), rawBody, secret, {
      now: timestamp * 1000,
    })).toBe(false);
    expect(verifyWebhook(headersFor(prettyBody, timestamp), Buffer.from(prettyBody, 'utf8'), secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('rejects stale timestamps', () => {
    expect(verifyWebhook(headersFor(rawBody, timestamp), rawBody, secret, {
      now: (timestamp + 301) * 1000,
      toleranceSeconds: 300,
    })).toBe(false);
  });

  it('supports numeric replay tolerance for the PRD helper shape', () => {
    expect(verifyWebhook(headersFor(rawBody, timestamp), rawBody, secret, 301)).toBe(false);
  });

  it('rejects missing signature headers', () => {
    expect(verifyWebhook({}, rawBody, secret, {
      now: timestamp * 1000,
    })).toBe(false);
  });

  it('rejects malformed signature headers', () => {
    const malformedHeaders = [
      { 'Ship-Signature': `t=${timestamp}` },
      { 'Ship-Signature': `v1=${signatureFor(rawBody, timestamp).split('v1=')[1]}` },
      { 'Ship-Signature': `t=not-a-timestamp,v1=${signatureFor(rawBody, timestamp).split('v1=')[1]}` },
      { 'Ship-Signature': `t=${timestamp},v1=not-hex` },
    ];

    for (const headers of malformedHeaders) {
      expect(verifyWebhook(headers, rawBody, secret, {
        now: timestamp * 1000,
      })).toBe(false);
    }
  });
});

describe('SUPPORTED_WEBHOOK_EVENT_TYPES', () => {
  it('exposes the shared public webhook event contract', () => {
    expect(SDK_WEBHOOK_EVENT_TYPES).toEqual(SHARED_WEBHOOK_EVENT_TYPES);
  });
});

function signatureFor(rawBody: string, timestamp: number): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

function headersFor(rawBody: string, timestamp: number): Record<string, string> {
  return { 'Ship-Signature': signatureFor(rawBody, timestamp) };
}

class TestHeaders {
  constructor(private readonly values: Record<string, string>) {}

  get(name: string): string | null {
    return this.values[name.toLowerCase()] ?? null;
  }
}
