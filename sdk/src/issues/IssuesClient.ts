import type { ShipClient } from '../ShipClient.js';
import { paginateCursor } from '../pagination.js';
import type {
  AssignIssueInput,
  AssignedShipIssue,
  CreateIssueInput,
  ListIssuesOptions,
  ListIssuesResponse,
  ShipIssue,
  UpdateIssueInput,
  UpdateIssueStatusInput,
} from '../types.js';

export class IssuesClient {
  constructor(private readonly client: ShipClient) {}

  async list(options: ListIssuesOptions = {}): Promise<ListIssuesResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }
    if (options.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }
    if (options.state !== undefined) {
      query.set('state', options.state);
    }
    if (options.priority !== undefined) {
      query.set('priority', options.priority);
    }
    if (options.assignee_id !== undefined) {
      query.set('assignee_id', options.assignee_id);
    }

    return this.client.request<ListIssuesResponse>('GET', '/issues', { query });
  }

  iterate(options: ListIssuesOptions = {}): AsyncGenerator<ShipIssue, void, unknown> {
    return paginateCursor(options, (pageOptions) => this.list(pageOptions));
  }

  async get(id: string): Promise<ShipIssue> {
    return this.client.request<ShipIssue>('GET', `/issues/${encodeURIComponent(id)}`);
  }

  async create(input: CreateIssueInput): Promise<ShipIssue> {
    return this.client.request<ShipIssue>('POST', '/issues', { body: input });
  }

  async update(id: string, input: UpdateIssueInput): Promise<ShipIssue> {
    return this.client.request<ShipIssue>('PATCH', `/issues/${encodeURIComponent(id)}`, { body: input });
  }

  async updateStatus(id: string, input: UpdateIssueStatusInput): Promise<ShipIssue> {
    return this.client.request<ShipIssue>(
      'PATCH',
      `/issues/${encodeURIComponent(id)}/status`,
      { body: input },
    );
  }

  async assign(id: string, input: AssignIssueInput): Promise<AssignedShipIssue> {
    return this.client.request<AssignedShipIssue>(
      'POST',
      `/issues/${encodeURIComponent(id)}/assign`,
      { body: input },
    );
  }
}
