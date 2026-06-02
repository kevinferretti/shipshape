import type { ShipClient } from '../ShipClient.js';
import type {
  CreatedShipWebhookSubscription,
  CreateWebhookSubscriptionInput,
  ListWebhookDeliveriesOptions,
  ListWebhookDeliveriesResponse,
  ListWebhookSubscriptionsResponse,
  ShipWebhookDelivery,
} from '../types.js';

export class WebhooksClient {
  constructor(private readonly client: ShipClient) {}

  async list(): Promise<ListWebhookSubscriptionsResponse> {
    return this.client.request<ListWebhookSubscriptionsResponse>('GET', '/webhooks');
  }

  async create(input: CreateWebhookSubscriptionInput): Promise<CreatedShipWebhookSubscription> {
    return this.client.request<CreatedShipWebhookSubscription>('POST', '/webhooks', { body: input });
  }

  async rotate(id: string): Promise<CreatedShipWebhookSubscription> {
    return this.client.request<CreatedShipWebhookSubscription>('POST', `/webhooks/${encodeURIComponent(id)}/rotate`);
  }

  async listDeliveries(options: ListWebhookDeliveriesOptions = {}): Promise<ListWebhookDeliveriesResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }

    return this.client.request<ListWebhookDeliveriesResponse>('GET', '/webhooks/deliveries', { query });
  }

  async replayDelivery(id: string): Promise<ShipWebhookDelivery> {
    return this.client.request<ShipWebhookDelivery>(
      'POST',
      `/webhooks/deliveries/${encodeURIComponent(id)}/replay`
    );
  }
}
