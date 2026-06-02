import { DocumentsClient } from './documents/DocumentsClient.js';
import {
  ShipApiError,
  ShipHttpError,
  ShipNetworkError,
  isShipApiErrorResponse,
} from './errors.js';
import type { ShipClientOptions, ShipMe } from './types.js';

export class ShipClient {
  readonly documents: DocumentsClient;

  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ShipClientOptions) {
    if (!options.token) {
      throw new Error('ShipClient requires a token');
    }

    this.baseUrl = normalizeBaseUrl(options.baseUrl ?? 'http://localhost:3000');
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;

    if (!this.fetchImpl) {
      throw new Error('ShipClient requires a fetch implementation');
    }

    this.documents = new DocumentsClient(this);
  }

  async me(): Promise<ShipMe> {
    return this.request<ShipMe>('GET', '/me');
  }

  async request<TResponse>(
    method: string,
    path: string,
    options: {
      query?: URLSearchParams;
      body?: unknown;
    } = {}
  ): Promise<TResponse> {
    const url = new URL(`/api/v1${path}`, this.baseUrl);
    if (options.query) {
      url.search = options.query.toString();
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch (error) {
      throw new ShipNetworkError('Ship API request failed', { cause: error });
    }

    const body = await readJsonBody(response);

    if (!response.ok) {
      if (isShipApiErrorResponse(body)) {
        throw new ShipApiError(body, response.status);
      }

      throw new ShipHttpError(`Ship API returned HTTP ${response.status}`, response.status, body);
    }

    return body as TResponse;
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new ShipHttpError('Ship API returned invalid JSON', response.status, text);
  }
}
