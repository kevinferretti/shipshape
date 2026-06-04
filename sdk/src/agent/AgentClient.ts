import type { ShipClient } from '../ShipClient.js';
import type {
  ShipAgentContextResponse,
  ShipAgentProactiveCandidatesResponse,
} from '../types.js';

export class AgentClient {
  constructor(private readonly client: ShipClient) {}

  async getFleetGraphContext(options: {
    document_id?: string | null;
  } = {}): Promise<ShipAgentContextResponse> {
    const query = new URLSearchParams();
    if (options.document_id) {
      query.set('document_id', options.document_id);
    }

    return this.client.request<ShipAgentContextResponse>('GET', '/agent/fleetgraph/context', { query });
  }

  async listFleetGraphProactiveCandidates(): Promise<ShipAgentProactiveCandidatesResponse> {
    return this.client.request<ShipAgentProactiveCandidatesResponse>(
      'GET',
      '/agent/fleetgraph/proactive-candidates',
    );
  }
}
