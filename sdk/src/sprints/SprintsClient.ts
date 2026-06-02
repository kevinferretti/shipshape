import type { ShipClient } from '../ShipClient.js';
import { paginateCursor } from '../pagination.js';
import type {
  ListSprintsOptions,
  ListSprintsResponse,
  ShipSprint,
  ShipSprintTransition,
} from '../types.js';

export class SprintsClient {
  constructor(private readonly client: ShipClient) {}

  async list(options: ListSprintsOptions = {}): Promise<ListSprintsResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }
    if (options.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }
    if (options.status !== undefined) {
      query.set('status', options.status);
    }

    return this.client.request<ListSprintsResponse>('GET', '/sprints', { query });
  }

  iterate(options: ListSprintsOptions = {}): AsyncGenerator<ShipSprint, void, unknown> {
    return paginateCursor(options, (pageOptions) => this.list(pageOptions));
  }

  async get(id: string): Promise<ShipSprint> {
    return this.client.request<ShipSprint>('GET', `/sprints/${encodeURIComponent(id)}`);
  }

  async start(id: string): Promise<ShipSprintTransition> {
    return this.client.request<ShipSprintTransition>('POST', `/sprints/${encodeURIComponent(id)}/start`);
  }

  async complete(id: string): Promise<ShipSprintTransition> {
    return this.client.request<ShipSprintTransition>('POST', `/sprints/${encodeURIComponent(id)}/complete`);
  }
}
