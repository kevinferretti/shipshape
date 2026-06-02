export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ShipClientOptions = {
  baseUrl?: string;
  token: string;
  fetch?: typeof fetch;
};

export type ShipClientFromTokenStoreOptions = {
  baseUrl?: string;
  clientId?: string;
  tokenStore: ITokenStore;
  fetch?: typeof fetch;
};

export type ShipTokenSet = {
  accessToken: string;
  refreshToken?: string;
  clientId?: string;
  tokenType: 'Bearer';
  expiresAt: string;
  scope: string[];
  tokenId?: string;
};

export interface ITokenStore {
  save(tokens: ShipTokenSet): Promise<void>;
  load?(): Promise<ShipTokenSet | null>;
  clear?(): Promise<void>;
}

export type DeviceLoginPrompt = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
};

export type DeviceLoginOptions = {
  baseUrl?: string;
  clientId: string;
  scope?: string[];
  tokenStore: ITokenStore;
  fetch?: typeof fetch;
  onVerificationRequired?: (prompt: DeviceLoginPrompt) => void | Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
};

export type ShipMe = {
  app: {
    id: string;
    clientId: string;
    name: string;
  };
  user: {
    id: string;
    email: string;
    name: string;
  };
  workspace: {
    id: string;
    name: string;
    role: string;
  };
  scopes: string[];
  token_id: string;
  request_id: string;
};

export type ShipDocument = {
  id: string;
  document_type: 'wiki';
  title: string;
  content: JsonValue | unknown;
  created_at: string;
  updated_at: string;
};

export type ListDocumentsOptions = {
  limit?: number;
  cursor?: string;
};

export type ListDocumentsResponse = {
  data: ShipDocument[];
  next_cursor: string | null;
};

export type CreateDocumentInput = {
  title?: string;
  content?: unknown;
};

export type AssignIssueInput = {
  assignee_id: string;
};

export type AssignedShipIssue = {
  id: string;
  title: string;
  assignee_id: string;
  updated_at: string;
};

export type WebhookEventType = 'document.created';

export type ShipWebhookSubscription = {
  id: string;
  target_url: string;
  event_types: WebhookEventType[];
  active: boolean;
  signing_secret_fingerprint: string;
  signing_secret_version: number;
  created_at: string;
  updated_at: string;
};

export type CreatedShipWebhookSubscription = ShipWebhookSubscription & {
  signing_secret: string;
};

export type CreateWebhookSubscriptionInput = {
  target_url: string;
  event_types: WebhookEventType[];
};

export type ListWebhookSubscriptionsResponse = {
  data: ShipWebhookSubscription[];
};

export type WebhookDeliveryStatus = 'pending' | 'success' | 'failed' | 'dlq';

export type ShipWebhookDelivery = {
  id: string;
  webhook_subscription_id: string;
  webhook_event_id: string;
  event_type: WebhookEventType;
  signing_secret_version: number;
  attempt_number: number;
  status: WebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  next_attempt_at: string | null;
  completed_at: string | null;
};

export type ListWebhookDeliveriesOptions = {
  limit?: number;
};

export type ListWebhookDeliveriesResponse = {
  data: ShipWebhookDelivery[];
};
