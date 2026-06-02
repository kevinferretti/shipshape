import type { ShipClient } from '../ShipClient.js';
import type {
  AssignIssueInput,
  AssignedShipIssue,
} from '../types.js';

export class IssuesClient {
  constructor(private readonly client: ShipClient) {}

  async assign(id: string, input: AssignIssueInput): Promise<AssignedShipIssue> {
    return this.client.request<AssignedShipIssue>(
      'POST',
      `/issues/${encodeURIComponent(id)}/assign`,
      { body: input },
    );
  }
}
