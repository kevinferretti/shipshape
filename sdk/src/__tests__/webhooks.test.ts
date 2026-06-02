import crypto from 'crypto';
import { describe, expect, it } from 'vitest';
import { SUPPORTED_WEBHOOK_EVENT_TYPES, verifyWebhook } from '../index.js';

const secret = 'whsec_test_secret';

describe('verifyWebhook', () => {
  const rawBody = JSON.stringify({ type: 'document.created', data: { id: 'doc-id' } });
  const timestamp = 1_767_225_600;

  it('accepts valid signatures', () => {
    expect(verifyWebhook(rawBody, signatureFor(rawBody, timestamp), secret, {
      now: timestamp * 1000,
    })).toBe(true);
  });

  it('rejects tampered payloads', () => {
    expect(verifyWebhook(`${rawBody} `, signatureFor(rawBody, timestamp), secret, {
      now: timestamp * 1000,
    })).toBe(false);
  });

  it('rejects stale timestamps', () => {
    expect(verifyWebhook(rawBody, signatureFor(rawBody, timestamp), secret, {
      now: (timestamp + 301) * 1000,
      toleranceSeconds: 300,
    })).toBe(false);
  });
});

describe('SUPPORTED_WEBHOOK_EVENT_TYPES', () => {
  it('exposes every PRD webhook event type', () => {
    expect(SUPPORTED_WEBHOOK_EVENT_TYPES).toEqual([
      'document.created',
      'document.updated',
      'document.deleted',
      'issue.created',
      'issue.assigned',
      'issue.status_changed',
      'sprint.started',
      'sprint.completed',
    ]);
  });
});

function signatureFor(rawBody: string, timestamp: number): string {
  const mac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  return `t=${timestamp},v1=${mac}`;
}
