import type { ShipClient } from '../ShipClient.js';
import type {
  CreateDocumentInput,
  ListDocumentsOptions,
  ListDocumentsResponse,
  ShipDocument,
} from '../types.js';

export class DocumentsClient {
  constructor(private readonly client: ShipClient) {}

  async list(options: ListDocumentsOptions = {}): Promise<ListDocumentsResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }

    if (options.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }

    return this.client.request<ListDocumentsResponse>('GET', '/documents', { query });
  }

  async get(id: string): Promise<ShipDocument> {
    return this.client.request<ShipDocument>('GET', `/documents/${encodeURIComponent(id)}`);
  }

  async create(input: CreateDocumentInput = {}): Promise<ShipDocument> {
    return this.client.request<ShipDocument>('POST', '/documents', { body: input });
  }
}
