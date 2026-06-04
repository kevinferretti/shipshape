import http from 'node:http';

export type IncomingWebhookRequest = {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
};

export type WebhookHandler = (request: IncomingWebhookRequest) => Promise<{ status: number; body: string }>;

export async function startWebhookServer(options: {
  port: number;
  path: string;
  handler: WebhookHandler;
}): Promise<http.Server> {
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== options.path) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not_found' }));
      return;
    }

    try {
      const rawBody = await readBody(request);
      const result = await options.handler({ headers: request.headers, rawBody });
      response.writeHead(result.status, { 'content-type': 'application/json' });
      response.end(result.body);
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : 'server_error' }));
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port, '0.0.0.0', resolve);
  });
  return server;
}

function readBody(request: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('error', reject);
    request.on('end', () => resolve(Buffer.concat(chunks)));
  });
}
