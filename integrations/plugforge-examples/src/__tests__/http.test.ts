import type http from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readWebhookBody, RequestBodyTooLargeError } from '../http.js';

describe('Plugforge example HTTP listener', () => {
  it('rejects oversized webhook bodies before buffering beyond the configured limit', async () => {
    const request = Object.assign(Readable.from([Buffer.from('this body is too large')]), {
      headers: { 'content-length': '22' },
    }) as http.IncomingMessage;

    await expect(readWebhookBody(request, 8)).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });
});
