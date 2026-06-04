import type { ShipClient } from '../ShipClient.js';
import { paginateCursor } from '../pagination.js';
import type {
  CreatedShipWebhookSubscription,
  CreateWebhookSubscriptionInput,
  ListWebhookDeliveriesOptions,
  ListWebhookDeliveriesResponse,
  ListWebhookSubscriptionsOptions,
  ListWebhookSubscriptionsResponse,
  ShipWebhookDelivery,
  ShipWebhookSubscription,
  UpdateWebhookSubscriptionInput,
} from '../types.js';

export class WebhooksClient {
  constructor(private readonly client: ShipClient) {}

  async list(options: ListWebhookSubscriptionsOptions = {}): Promise<ListWebhookSubscriptionsResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }

    if (options.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }

    return this.client.request<ListWebhookSubscriptionsResponse>('GET', '/webhooks', { query });
  }

  iterate(options: ListWebhookSubscriptionsOptions = {}): AsyncGenerator<ShipWebhookSubscription, void, unknown> {
    return paginateCursor(options, (pageOptions) => this.list(pageOptions));
  }

  async create(input: CreateWebhookSubscriptionInput): Promise<CreatedShipWebhookSubscription> {
    return this.client.request<CreatedShipWebhookSubscription>('POST', '/webhooks', { body: input });
  }

  async update(id: string, input: UpdateWebhookSubscriptionInput): Promise<ShipWebhookSubscription> {
    return this.client.request<ShipWebhookSubscription>(
      'PATCH',
      `/webhooks/${encodeURIComponent(id)}`,
      { body: input },
    );
  }

  async deactivate(id: string): Promise<ShipWebhookSubscription> {
    return this.update(id, { active: false });
  }

  async reactivate(id: string): Promise<ShipWebhookSubscription> {
    return this.update(id, { active: true });
  }

  async delete(id: string): Promise<void> {
    await this.client.request<void>('DELETE', `/webhooks/${encodeURIComponent(id)}`);
  }

  async rotate(id: string): Promise<CreatedShipWebhookSubscription> {
    return this.client.request<CreatedShipWebhookSubscription>('POST', `/webhooks/${encodeURIComponent(id)}/rotate`);
  }

  async listDeliveries(options: ListWebhookDeliveriesOptions = {}): Promise<ListWebhookDeliveriesResponse> {
    const query = new URLSearchParams();

    if (options.limit !== undefined) {
      query.set('limit', String(options.limit));
    }

    if (options.cursor !== undefined) {
      query.set('cursor', options.cursor);
    }

    appendQueryValues(query, 'status', options.status);
    appendQueryValues(query, 'event_type', options.event_type);

    if (options.created_after !== undefined) {
      query.set('created_after', options.created_after);
    }

    if (options.created_before !== undefined) {
      query.set('created_before', options.created_before);
    }

    return this.client.request<ListWebhookDeliveriesResponse>('GET', '/webhooks/deliveries', { query });
  }

  iterateDeliveries(options: ListWebhookDeliveriesOptions = {}): AsyncGenerator<ShipWebhookDelivery, void, unknown> {
    return paginateCursor(options, (pageOptions) => this.listDeliveries(pageOptions));
  }

  async replayDelivery(id: string): Promise<ShipWebhookDelivery> {
    return this.client.request<ShipWebhookDelivery>(
      'POST',
      `/webhooks/deliveries/${encodeURIComponent(id)}/replay`
    );
  }
}

function appendQueryValues(query: URLSearchParams, key: string, value: string | string[] | undefined): void {
  if (value === undefined) return;
  const values = Array.isArray(value) ? value : [value];
  for (const item of values) {
    query.append(key, item);
  }
}
