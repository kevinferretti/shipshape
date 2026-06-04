export type SdkPublicRouteMethod = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: `/${string}`;
  sdkMethod: string;
  request: {
    params?: readonly string[];
    query?: readonly string[];
    body?: readonly string[];
  };
  response: {
    status: number;
    fields?: readonly string[];
    paginated: boolean;
  };
};

export const SDK_PUBLIC_ROUTE_METHODS = [
  {
    method: 'GET',
    path: '/me',
    sdkMethod: 'ShipClient.me',
    request: {},
    response: {
      status: 200,
      fields: ['app', 'user', 'workspace', 'scopes', 'token_id', 'request_id'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/documents',
    sdkMethod: 'ShipClient.documents.list',
    request: {
      query: ['cursor', 'limit'],
    },
    response: {
      status: 200,
      fields: ['data', 'next_cursor'],
      paginated: true,
    },
  },
  {
    method: 'GET',
    path: '/agent/fleetgraph/context',
    sdkMethod: 'ShipClient.agent.getFleetGraphContext',
    request: {
      query: ['document_id'],
    },
    response: {
      status: 200,
      fields: ['context', 'workspace'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/agent/fleetgraph/proactive-candidates',
    sdkMethod: 'ShipClient.agent.listFleetGraphProactiveCandidates',
    request: {},
    response: {
      status: 200,
      fields: ['data'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/agent/fleetgraph/use-case-context',
    sdkMethod: 'ShipClient.agent.getFleetGraphUseCaseContext',
    request: {
      query: ['document_id', 'use_case', 'user_message'],
    },
    response: {
      status: 200,
      fields: ['context'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/documents/:id',
    sdkMethod: 'ShipClient.documents.get',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: ['content', 'created_at', 'document_type', 'id', 'title', 'updated_at'],
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/documents',
    sdkMethod: 'ShipClient.documents.create',
    request: {
      body: ['content', 'title'],
    },
    response: {
      status: 201,
      fields: ['content', 'created_at', 'document_type', 'id', 'title', 'updated_at'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/issues',
    sdkMethod: 'ShipClient.issues.list',
    request: {
      query: ['assignee_id', 'cursor', 'limit', 'priority', 'state'],
    },
    response: {
      status: 200,
      fields: ['data', 'next_cursor'],
      paginated: true,
    },
  },
  {
    method: 'GET',
    path: '/issues/:id',
    sdkMethod: 'ShipClient.issues.get',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'assignee_id',
        'belongs_to',
        'cancelled_at',
        'completed_at',
        'content',
        'created_at',
        'display_id',
        'estimate',
        'id',
        'priority',
        'reopened_at',
        'source',
        'started_at',
        'state',
        'ticket_number',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/issues',
    sdkMethod: 'ShipClient.issues.create',
    request: {
      body: ['assignee_id', 'belongs_to', 'content', 'estimate', 'priority', 'state', 'title'],
    },
    response: {
      status: 201,
      fields: [
        'assignee_id',
        'belongs_to',
        'cancelled_at',
        'completed_at',
        'content',
        'created_at',
        'display_id',
        'estimate',
        'id',
        'priority',
        'reopened_at',
        'source',
        'started_at',
        'state',
        'ticket_number',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'PATCH',
    path: '/issues/:id',
    sdkMethod: 'ShipClient.issues.update',
    request: {
      params: ['id'],
      body: ['assignee_id', 'belongs_to', 'content', 'estimate', 'expected_updated_at', 'priority', 'state', 'title'],
    },
    response: {
      status: 200,
      fields: [
        'assignee_id',
        'belongs_to',
        'cancelled_at',
        'completed_at',
        'content',
        'created_at',
        'display_id',
        'estimate',
        'id',
        'priority',
        'reopened_at',
        'source',
        'started_at',
        'state',
        'ticket_number',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'PATCH',
    path: '/issues/:id/status',
    sdkMethod: 'ShipClient.issues.updateStatus',
    request: {
      params: ['id'],
      body: ['state'],
    },
    response: {
      status: 200,
      fields: [
        'assignee_id',
        'belongs_to',
        'cancelled_at',
        'completed_at',
        'content',
        'created_at',
        'display_id',
        'estimate',
        'id',
        'priority',
        'reopened_at',
        'source',
        'started_at',
        'state',
        'ticket_number',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/issues/:id/assign',
    sdkMethod: 'ShipClient.issues.assign',
    request: {
      params: ['id'],
      body: ['assignee_id'],
    },
    response: {
      status: 200,
      fields: ['assignee_id', 'id', 'title', 'updated_at'],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/sprints',
    sdkMethod: 'ShipClient.sprints.list',
    request: {
      query: ['cursor', 'limit', 'status'],
    },
    response: {
      status: 200,
      fields: ['data', 'next_cursor'],
      paginated: true,
    },
  },
  {
    method: 'GET',
    path: '/sprints/:id',
    sdkMethod: 'ShipClient.sprints.get',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'completed_at',
        'completed_count',
        'created_at',
        'id',
        'issue_count',
        'owner_id',
        'planned_issue_ids',
        'program_id',
        'snapshot_taken_at',
        'sprint_number',
        'started_at',
        'started_count',
        'status',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/sprints/:id/start',
    sdkMethod: 'ShipClient.sprints.start',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'completed_at',
        'completed_count',
        'created_at',
        'id',
        'issue_count',
        'owner_id',
        'planned_issue_ids',
        'program_id',
        'snapshot_issue_count',
        'snapshot_taken_at',
        'sprint_number',
        'started_at',
        'started_count',
        'status',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/sprints/:id/complete',
    sdkMethod: 'ShipClient.sprints.complete',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'completed_at',
        'completed_count',
        'created_at',
        'id',
        'issue_count',
        'owner_id',
        'planned_issue_ids',
        'program_id',
        'snapshot_issue_count',
        'snapshot_taken_at',
        'sprint_number',
        'started_at',
        'started_count',
        'status',
        'title',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/webhooks',
    sdkMethod: 'ShipClient.webhooks.list',
    request: {
      query: ['cursor', 'limit'],
    },
    response: {
      status: 200,
      fields: ['data', 'next_cursor'],
      paginated: true,
    },
  },
  {
    method: 'POST',
    path: '/webhooks',
    sdkMethod: 'ShipClient.webhooks.create',
    request: {
      body: ['event_types', 'target_url'],
    },
    response: {
      status: 201,
      fields: [
        'active',
        'created_at',
        'event_types',
        'id',
        'signing_secret',
        'signing_secret_fingerprint',
        'signing_secret_version',
        'target_url',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'PATCH',
    path: '/webhooks/:id',
    sdkMethod: 'ShipClient.webhooks.update',
    request: {
      params: ['id'],
      body: ['active', 'event_types', 'target_url'],
    },
    response: {
      status: 200,
      fields: [
        'active',
        'created_at',
        'event_types',
        'id',
        'signing_secret_fingerprint',
        'signing_secret_version',
        'target_url',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'DELETE',
    path: '/webhooks/:id',
    sdkMethod: 'ShipClient.webhooks.delete',
    request: {
      params: ['id'],
    },
    response: {
      status: 204,
      paginated: false,
    },
  },
  {
    method: 'POST',
    path: '/webhooks/:id/rotate',
    sdkMethod: 'ShipClient.webhooks.rotate',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'active',
        'created_at',
        'event_types',
        'id',
        'signing_secret',
        'signing_secret_fingerprint',
        'signing_secret_version',
        'target_url',
        'updated_at',
      ],
      paginated: false,
    },
  },
  {
    method: 'GET',
    path: '/webhooks/deliveries',
    sdkMethod: 'ShipClient.webhooks.listDeliveries',
    request: {
      query: ['created_after', 'created_before', 'cursor', 'event_type', 'limit', 'status'],
    },
    response: {
      status: 200,
      fields: ['data', 'next_cursor'],
      paginated: true,
    },
  },
  {
    method: 'POST',
    path: '/webhooks/deliveries/:id/replay',
    sdkMethod: 'ShipClient.webhooks.replayDelivery',
    request: {
      params: ['id'],
    },
    response: {
      status: 200,
      fields: [
        'attempt_number',
        'attempted_at',
        'attempts',
        'completed_at',
        'error_message',
        'event_type',
        'id',
        'idempotency_key',
        'latency_ms',
        'next_attempt_at',
        'platform_event_id',
        'request_url',
        'response_excerpt',
        'response_status',
        'signing_secret_version',
        'status',
        'webhook_event_id',
        'webhook_subscription_id',
      ],
      paginated: false,
    },
  },
] as const satisfies readonly SdkPublicRouteMethod[];
