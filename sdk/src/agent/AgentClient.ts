import type { ShipClient } from '../ShipClient.js';
import type {
  ShipAgentFleetGraphUseCase,
  ShipAgentContextResponse,
  ShipAgentProactiveCandidatesResponse,
  ShipAgentUseCaseContextResponse,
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

  async getFleetGraphUseCaseContext(options: {
    document_id: string;
    use_case: ShipAgentFleetGraphUseCase;
    user_message?: string | null;
  }): Promise<ShipAgentUseCaseContextResponse> {
    const query = new URLSearchParams();
    query.set('document_id', options.document_id);
    query.set('use_case', options.use_case);
    if (options.user_message) {
      query.set('user_message', options.user_message);
    }

    return this.client.request<ShipAgentUseCaseContextResponse>(
      'GET',
      '/agent/fleetgraph/use-case-context',
      { query },
    );
  }
}
