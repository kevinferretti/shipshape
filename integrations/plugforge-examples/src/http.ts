import http from 'node:http';

export type IncomingWebhookRequest = {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
};

export type WebhookHandler = (request: IncomingWebhookRequest) => Promise<{ status: number; body: string }>;

export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

export class RequestBodyTooLargeError extends Error {
  readonly status = 413;

  constructor(readonly maxBytes: number) {
    super(`Request body exceeds ${maxBytes} bytes`);
    this.name = 'RequestBodyTooLargeError';
  }
}

export async function startWebhookServer(options: {
  port: number;
  path: string;
  handler: WebhookHandler;
  maxBodyBytes?: number;
}): Promise<http.Server> {
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== options.path) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    try {
      const rawBody = await readWebhookBody(request, options.maxBodyBytes ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES);
      const result = await options.handler({ headers: request.headers, rawBody });
      response.writeHead(result.status, { 'content-type': 'application/json' });
      response.end(result.body);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        response.writeHead(error.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'payload_too_large', max_body_bytes: error.maxBytes }));
        return;
      }
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'server_error' }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

export function readWebhookBody(request: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLength = request.headers['content-length'];
    const declaredBytes = typeof contentLength === 'string' ? Number.parseInt(contentLength, 10) : Number.NaN;
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      request.resume();
      reject(new RequestBodyTooLargeError(maxBytes));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let exceeded = false;
    request.on('data', (chunk: Buffer) => {
      if (exceeded) return;
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        exceeded = true;
        request.resume();
        reject(new RequestBodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });
    request.on('error', reject);
    request.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
