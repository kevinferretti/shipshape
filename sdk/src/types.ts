import type { ShipClient } from './ShipClient.js';

export const SUPPORTED_WEBHOOK_EVENT_TYPES = [
  'document.created',
  'document.updated',
  'document.deleted',
  'issue.created',
  'issue.assigned',
  'issue.status_changed',
  'sprint.started',
  'sprint.completed',
] as const;

export type WebhookEventType = typeof SUPPORTED_WEBHOOK_EVENT_TYPES[number];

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
  clientSecret?: string;
  tokenStore: ITokenStore;
  fetch?: typeof fetch;
};

export type ShipClientAuthorizationCodeFlowOptions = {
  baseUrl?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scope?: string[];
  state?: string;
  codeVerifier?: string;
  tokenStore: ITokenStore;
  fetch?: typeof fetch;
};

export type ShipAuthorizationCodeFlow = {
  authorizationUrl: string;
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  state: string;
  exchange(code: string): Promise<ShipClient>;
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

export type ShipIssueState =
  | 'triage'
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'cancelled';

export type ShipIssuePriority = 'urgent' | 'high' | 'medium' | 'low' | 'none';

export type ShipBelongsToEntry = {
  id: string;
  type: 'program' | 'project' | 'sprint' | 'parent';
};

export type ShipIssue = {
  id: string;
  title: string;
  state: ShipIssueState;
  priority: ShipIssuePriority;
  assignee_id: string | null;
  estimate: number | null;
  source: string;
  ticket_number: number | null;
  display_id: string | null;
  content: unknown;
  belongs_to: ShipBelongsToEntry[];
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  reopened_at: string | null;
};

export type ListIssuesOptions = {
  limit?: number;
  cursor?: string;
  state?: ShipIssueState;
  priority?: ShipIssuePriority;
  assignee_id?: string | 'unassigned';
};

export type ListIssuesResponse = {
  data: ShipIssue[];
  next_cursor: string | null;
};

export type CreateIssueInput = {
  title: string;
  state?: ShipIssueState;
  priority?: ShipIssuePriority;
  assignee_id?: string | null;
  estimate?: number | null;
  content?: unknown;
  belongs_to?: ShipBelongsToEntry[];
};

export type UpdateIssueInput = {
  expected_updated_at?: string;
  title?: string;
  state?: ShipIssueState;
  priority?: ShipIssuePriority;
  assignee_id?: string | null;
  estimate?: number | null;
  content?: unknown;
  belongs_to?: ShipBelongsToEntry[];
};

export type UpdateIssueStatusInput = {
  state: ShipIssueState;
};

export type AssignedShipIssue = {
  id: string;
  title: string;
  assignee_id: string;
  updated_at: string;
};

export type ShipSprintStatus = 'planning' | 'active' | 'completed';

export type ShipSprint = {
  id: string;
  title: string;
  sprint_number: number;
  status: ShipSprintStatus;
  owner_id: string | null;
  program_id: string | null;
  issue_count: number;
  completed_count: number;
  started_count: number;
  planned_issue_ids: string[] | null;
  snapshot_taken_at: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
};

export type ListSprintsOptions = {
  limit?: number;
  cursor?: string;
  status?: ShipSprintStatus;
};

export type ListSprintsResponse = {
  data: ShipSprint[];
  next_cursor: string | null;
};

export type ShipSprintTransition = ShipSprint & {
  snapshot_issue_count?: number;
};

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

export type UpdateWebhookSubscriptionInput = {
  target_url?: string;
  event_types?: WebhookEventType[];
  active?: boolean;
};

export type ListWebhookSubscriptionsOptions = {
  limit?: number;
  cursor?: string;
};

export type ListWebhookSubscriptionsResponse = {
  data: ShipWebhookSubscription[];
  next_cursor: string | null;
};

export type WebhookDeliveryStatus = 'pending' | 'success' | 'failed' | 'dlq';

export type ShipWebhookDeliveryAttempt = {
  id: string;
  attempt_number: number;
  status: WebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  completed_at: string | null;
};

export type ShipWebhookDelivery = {
  id: string;
  webhook_subscription_id: string;
  webhook_event_id: string;
  platform_event_id: string;
  idempotency_key: string;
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
  attempts: ShipWebhookDeliveryAttempt[];
};

export type ListWebhookDeliveriesOptions = {
  limit?: number;
  cursor?: string;
  status?: WebhookDeliveryStatus | WebhookDeliveryStatus[];
  event_type?: WebhookEventType | WebhookEventType[];
  created_after?: string;
  created_before?: string;
};

export type ListWebhookDeliveriesResponse = {
  data: ShipWebhookDelivery[];
  next_cursor: string | null;
};

export type ShipAgentWorkspaceSnapshot = {
  id: string;
  name: string;
  sprint_start_date: string;
};

export type ShipAgentDocumentContext = {
  id: string;
  document_type: string;
  title: string;
  properties: Record<string, unknown>;
  updated_at: string;
  content_text: string;
  associations: Array<{
    id: string;
    type: string;
    title: string;
    document_type: string;
  }>;
  related_documents: Array<{
    id: string;
    document_type: string;
    title: string;
    properties: Record<string, unknown>;
    updated_at: string;
  }>;
};

export type ShipAgentContextResponse = {
  workspace: ShipAgentWorkspaceSnapshot;
  context: ShipAgentDocumentContext | null;
};

export type ShipAgentFleetGraphUseCase =
  | 'weekly_plan_quality'
  | 'retro_evidence_check'
  | 'director_risk_summary';

export type ShipAgentUseCaseContextResponse = {
  context: Record<string, unknown>;
};

export type ShipAgentProactiveCandidate = {
  candidate_key: string;
  candidate_type: 'stale_issue' | 'unowned_high_priority_issue';
  id: string;
  title: string;
  ticket_number: number | null;
  state: string;
  priority: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  project_id: string | null;
  project_title: string | null;
  accountable_id: string | null;
  accountable_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: string;
  hours_since_update: number;
  content_text: string;
};

export type ShipAgentProactiveCandidatesResponse = {
  data: ShipAgentProactiveCandidate[];
};
