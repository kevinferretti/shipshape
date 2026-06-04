import express, { Request, Response, NextFunction } from 'express';
import cookie from 'cookie';
import { z } from 'zod';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import {
  oauthBearerMiddleware,
  type PublicAuthenticatedRequest,
} from '../../platform/auth/oauthBearer.js';
import {
  generatePublicOpenApiDocument,
  PublicOpenApiResponseSchema,
} from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import { definePublicRoute } from '../../platform/openapi/publicRoute.js';
import { validatePublicRequest } from '../../platform/api-errors/validatePublicRequest.js';
import { requireScope, requireScopes } from '../../platform/scopes/requireScope.js';
import { decodeStableDocumentCursor, encodeStableDocumentCursor } from '../../platform/pagination/cursor.js';
import { REQUIRED_EVENT_TYPES } from '../../platform/events/EventRegistry.js';
import { DocumentService } from '../../services/documents.js';
import { WebhookService } from '../../services/webhooks.js';
import {
  assignIssueAssignee,
  IssueServiceError,
  PUBLIC_ISSUE_PRIORITIES,
  PUBLIC_ISSUE_STATES,
  PublicIssueService,
} from '../../services/issues.js';
import {
  PUBLIC_SPRINT_STATUSES,
  SprintService,
  SprintServiceError,
} from '../../services/sprints.js';
import {
  getFleetGraphAgentContextSnapshot,
  getFleetGraphAgentUseCaseContext,
  getFleetGraphProactiveCandidates,
} from '../../services/fleetgraph.js';

const router = express.Router();

export function rejectLegacyPublicAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const hasLegacyApiToken = typeof authHeader === 'string' && authHeader.startsWith('Bearer ship_');
  const hasAuthorizationHeader = typeof authHeader === 'string' && authHeader.length > 0;
  const hasSessionCookie =
    typeof req.cookies?.session_id === 'string' || hasRawSessionCookie(req.headers.cookie);

  if (!hasLegacyApiToken && (!hasSessionCookie || hasAuthorizationHeader)) {
    next();
    return;
  }

  next(new ApiError('unauthorized', 'Public API requires OAuth bearer authentication'));
}

function hasRawSessionCookie(cookieHeader: Request['headers']['cookie']): boolean {
  if (typeof cookieHeader !== 'string') {
    return false;
  }

  return typeof cookie.parse(cookieHeader).session_id === 'string';
}

export const publicOpenApiRoute = definePublicRoute({
  method: 'GET',
  path: '/openapi.json',
  operationId: 'get_public_openapi',
  summary: 'Get public OpenAPI document',
  description: 'Returns the OpenAPI 3.1 contract for the public Ship API.',
  tags: ['Metadata'],
  requiredScope: null,
  authRequired: false,
  schemas: {
    response: PublicOpenApiResponseSchema,
  },
  errorResponses: [
    {
      status: 500,
      code: 'server_error',
      description: 'OpenAPI document generation failed',
    },
  ],
  paginated: false,
});

router.use(rejectLegacyPublicAuth);

router.get(publicOpenApiRoute.path, (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(generatePublicOpenApiDocument(publicRouteRegistry.list()));
});

export const PublicMeResponseSchema = z.object({
  app: z.object({
    id: z.string().uuid(),
    clientId: z.string(),
    name: z.string(),
  }),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    name: z.string(),
  }),
  workspace: z.object({
    id: z.string().uuid(),
    name: z.string(),
    role: z.string(),
  }),
  scopes: z.array(z.string()),
  token_id: z.string().uuid(),
  request_id: z.string(),
});

export const publicMeRoute = definePublicRoute({
  method: 'GET',
  path: '/me',
  operationId: 'get_public_me',
  summary: 'Get OAuth-authenticated user context',
  description: 'Returns the app, user, workspace, token, request, and granted scope context for the current OAuth access token.',
  tags: ['Identity'],
  requiredScope: null,
  authRequired: true,
  schemas: {
    response: PublicMeResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 401,
      code: 'malformed_bearer',
      description: 'OAuth bearer token is malformed',
    },
    {
      status: 401,
      code: 'invalid_token',
      description: 'OAuth bearer token is invalid',
    },
    {
      status: 401,
      code: 'token_expired',
      description: 'OAuth bearer token is expired',
    },
    {
      status: 401,
      code: 'revoked_app',
      description: 'OAuth app has been revoked',
    },
    {
      status: 401,
      code: 'membership_invalid',
      description: 'Workspace membership is no longer valid',
    },
  ],
  paginated: false,
});

router.get(publicMeRoute.path, oauthBearerMiddleware, (req, res) => {
  const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
  if (!publicAuth) {
    throw new Error('Public auth context missing after OAuth bearer middleware');
  }

  res.json({
    app: publicAuth.app,
    user: publicAuth.user,
    workspace: publicAuth.workspace,
    scopes: publicAuth.scopes,
    token_id: publicAuth.tokenId,
    request_id: publicAuth.requestId,
  });
});

const PublicDocumentIdParamsSchema = z.object({
  id: z.string().uuid(),
});
const PublicIssueIdParamsSchema = PublicDocumentIdParamsSchema;
const PublicSprintIdParamsSchema = PublicDocumentIdParamsSchema;
const PublicWebhookIdParamsSchema = PublicDocumentIdParamsSchema;
const PublicWebhookDeliveryIdParamsSchema = PublicDocumentIdParamsSchema;

const PublicAgentFleetGraphContextQuerySchema = z.object({
  document_id: z.string().uuid().optional(),
});
const PublicAgentFleetGraphUseCaseContextQuerySchema = z.object({
  document_id: z.string().uuid(),
  use_case: z.enum(['weekly_plan_quality', 'retro_evidence_check', 'director_risk_summary']),
  user_message: z.string().optional(),
});

const PublicDocumentsQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
});

const PublicDocumentContentSchema = z.unknown().nullable();
const PublicWebhookEventTypeSchema = z.enum(REQUIRED_EVENT_TYPES);
const PublicIssueStateSchema = z.enum(PUBLIC_ISSUE_STATES);
const PublicIssuePrioritySchema = z.enum(PUBLIC_ISSUE_PRIORITIES);
const PublicSprintStatusSchema = z.enum(PUBLIC_SPRINT_STATUSES);
const PublicBelongsToEntrySchema = z.object({
  id: z.string().uuid(),
  type: z.enum(['program', 'project', 'sprint', 'parent']),
});

export const PublicDocumentSchema = z.object({
  id: z.string().uuid(),
  document_type: z.literal('wiki'),
  title: z.string(),
  content: PublicDocumentContentSchema,
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const PublicDocumentsListResponseSchema = z.object({
  data: z.array(PublicDocumentSchema),
  next_cursor: z.string().nullable(),
});

export const CreatePublicDocumentBodySchema = z.object({
  title: z.string().min(1).max(255).optional().default('Untitled'),
  content: z.unknown().optional(),
}).strict();

const PublicIssuesQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
  state: PublicIssueStateSchema.optional(),
  priority: PublicIssuePrioritySchema.optional(),
  assignee_id: z.string().uuid().or(z.literal('unassigned')).optional(),
});

const PublicIssueSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  state: PublicIssueStateSchema,
  priority: PublicIssuePrioritySchema,
  assignee_id: z.string().uuid().nullable(),
  estimate: z.number().nullable(),
  source: z.string(),
  ticket_number: z.number().int().nullable(),
  display_id: z.string().nullable(),
  content: z.unknown().nullable(),
  belongs_to: z.array(PublicBelongsToEntrySchema),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  started_at: z.string().datetime().nullable(),
  completed_at: z.string().datetime().nullable(),
  cancelled_at: z.string().datetime().nullable(),
  reopened_at: z.string().datetime().nullable(),
});

const PublicIssuesListResponseSchema = z.object({
  data: z.array(PublicIssueSchema),
  next_cursor: z.string().nullable(),
});

const CreatePublicIssueBodySchema = z.object({
  title: z.string().min(1).max(500),
  state: PublicIssueStateSchema.optional().default('backlog'),
  priority: PublicIssuePrioritySchema.optional().default('medium'),
  assignee_id: z.string().uuid().nullable().optional(),
  estimate: z.number().positive().nullable().optional(),
  content: z.unknown().optional(),
  belongs_to: z.array(PublicBelongsToEntrySchema).optional().default([]),
}).strict();

const UpdatePublicIssueBodySchema = z.object({
  expected_updated_at: z.string().datetime().optional(),
  title: z.string().min(1).max(500).optional(),
  state: PublicIssueStateSchema.optional(),
  priority: PublicIssuePrioritySchema.optional(),
  assignee_id: z.string().uuid().nullable().optional(),
  estimate: z.number().positive().nullable().optional(),
  content: z.unknown().optional(),
  belongs_to: z.array(PublicBelongsToEntrySchema).optional(),
}).strict();

const UpdatePublicIssueStatusBodySchema = z.object({
  state: PublicIssueStateSchema,
}).strict();

const PublicSprintsQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
  status: PublicSprintStatusSchema.optional(),
});

const PublicSprintSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  sprint_number: z.number().int().positive(),
  status: PublicSprintStatusSchema,
  owner_id: z.string().uuid().nullable(),
  program_id: z.string().uuid().nullable(),
  issue_count: z.number().int().nonnegative(),
  completed_count: z.number().int().nonnegative(),
  started_count: z.number().int().nonnegative(),
  planned_issue_ids: z.array(z.string().uuid()).nullable(),
  snapshot_taken_at: z.string().datetime().nullable(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
  started_at: z.string().datetime().nullable(),
  completed_at: z.string().datetime().nullable(),
});

const PublicSprintsListResponseSchema = z.object({
  data: z.array(PublicSprintSchema),
  next_cursor: z.string().nullable(),
});

const PublicSprintTransitionResponseSchema = PublicSprintSchema.extend({
  snapshot_issue_count: z.number().int().nonnegative().optional(),
});

const PublicWebhookSubscriptionSchema = z.object({
  id: z.string().uuid(),
  target_url: z.string().url(),
  event_types: z.array(PublicWebhookEventTypeSchema),
  active: z.boolean(),
  signing_secret_fingerprint: z.string(),
  signing_secret_version: z.number().int().positive(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

const CreatePublicWebhookSubscriptionBodySchema = z.object({
  target_url: z.string().url().max(2048),
  event_types: z.array(PublicWebhookEventTypeSchema).min(1).max(10),
}).strict();

const UpdatePublicWebhookSubscriptionBodySchema = z.object({
  target_url: z.string().url().max(2048).optional(),
  event_types: z.array(PublicWebhookEventTypeSchema).min(1).max(10).optional(),
  active: z.boolean().optional(),
}).strict().refine(
  (body) => body.target_url !== undefined || body.event_types !== undefined || body.active !== undefined,
  { message: 'At least one webhook subscription field is required' }
);

const CreatedPublicWebhookSubscriptionSchema = PublicWebhookSubscriptionSchema.extend({
  signing_secret: z.string(),
});

const AssignPublicIssueBodySchema = z.object({
  assignee_id: z.string().uuid(),
}).strict();

const AssignedPublicIssueSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  assignee_id: z.string().uuid(),
  updated_at: z.string().datetime(),
});

const PublicWebhookSubscriptionsListResponseSchema = z.object({
  data: z.array(PublicWebhookSubscriptionSchema),
  next_cursor: z.string().nullable(),
});

const PublicWebhookSubscriptionsQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
});

const PublicWebhookDeliveriesQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
  status: z.preprocess((value) => {
    if (value === undefined) return undefined;
    const values = Array.isArray(value) ? value : [value];
    return values
      .flatMap((item) => String(item).split(','))
      .map((item) => item.trim())
      .filter(Boolean);
  }, z.array(z.enum(['pending', 'success', 'failed', 'dlq'])).max(4).optional().default([])),
  event_type: z.preprocess((value) => {
    if (value === undefined) return undefined;
    const values = Array.isArray(value) ? value : [value];
    return values
      .flatMap((item) => String(item).split(','))
      .map((item) => item.trim())
      .filter(Boolean);
  }, z.array(PublicWebhookEventTypeSchema).max(10).optional().default([])),
  created_after: z.string().datetime().optional(),
  created_before: z.string().datetime().optional(),
});

const PublicWebhookDeliverySchema = z.object({
  id: z.string().uuid(),
  webhook_subscription_id: z.string().uuid(),
  webhook_event_id: z.string().uuid(),
  platform_event_id: z.string().uuid(),
  idempotency_key: z.string(),
  event_type: PublicWebhookEventTypeSchema,
  signing_secret_version: z.number().int().positive(),
  attempt_number: z.number().int().positive(),
  status: z.enum(['pending', 'success', 'failed', 'dlq']),
  request_url: z.string().url(),
  response_status: z.number().int().min(100).max(599).nullable(),
  response_excerpt: z.string().nullable(),
  error_message: z.string().nullable(),
  latency_ms: z.number().int().nonnegative().nullable(),
  attempted_at: z.string().datetime(),
  next_attempt_at: z.string().datetime().nullable(),
  completed_at: z.string().datetime().nullable(),
  attempts: z.array(z.object({
    id: z.string().uuid(),
    attempt_number: z.number().int().positive(),
    status: z.enum(['pending', 'success', 'failed', 'dlq']),
    request_url: z.string().url(),
    response_status: z.number().int().min(100).max(599).nullable(),
    response_excerpt: z.string().nullable(),
    error_message: z.string().nullable(),
    latency_ms: z.number().int().nonnegative().nullable(),
    attempted_at: z.string().datetime(),
    completed_at: z.string().datetime().nullable(),
  })),
});

const PublicWebhookDeliveriesListResponseSchema = z.object({
  data: z.array(PublicWebhookDeliverySchema),
  next_cursor: z.string().nullable(),
});

const PublicAgentWorkspaceSnapshotSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  sprint_start_date: z.string(),
});

const PublicAgentDocumentContextSchema = z.object({
  id: z.string().uuid(),
  document_type: z.string(),
  title: z.string(),
  properties: z.record(z.unknown()),
  updated_at: z.string().datetime(),
  content_text: z.string(),
  associations: z.array(z.object({
    id: z.string().uuid(),
    type: z.string(),
    title: z.string(),
    document_type: z.string(),
  })),
  related_documents: z.array(z.object({
    id: z.string().uuid(),
    document_type: z.string(),
    title: z.string(),
    properties: z.record(z.unknown()),
    updated_at: z.string().datetime(),
  })),
});

const PublicAgentFleetGraphContextResponseSchema = z.object({
  workspace: PublicAgentWorkspaceSnapshotSchema,
  context: PublicAgentDocumentContextSchema.nullable(),
});

const PublicAgentFleetGraphUseCaseContextResponseSchema = z.object({
  context: z.record(z.unknown()),
});

const PublicAgentFleetGraphProactiveCandidateSchema = z.object({
  candidate_key: z.string(),
  candidate_type: z.enum(['stale_issue', 'unowned_high_priority_issue']),
  id: z.string().uuid(),
  title: z.string(),
  ticket_number: z.number().int().nullable(),
  state: z.string(),
  priority: z.string().nullable(),
  assignee_id: z.string().uuid().nullable(),
  assignee_name: z.string().nullable(),
  project_id: z.string().uuid().nullable(),
  project_title: z.string().nullable(),
  accountable_id: z.string().uuid().nullable(),
  accountable_name: z.string().nullable(),
  created_by: z.string().uuid().nullable(),
  created_by_name: z.string().nullable(),
  updated_at: z.string().datetime(),
  hours_since_update: z.number().int(),
  content_text: z.string(),
});

const PublicAgentFleetGraphProactiveCandidatesResponseSchema = z.object({
  data: z.array(PublicAgentFleetGraphProactiveCandidateSchema),
});

export const publicAgentFleetGraphContextRoute = definePublicRoute({
  method: 'GET',
  path: '/agent/fleetgraph/context',
  operationId: 'get_public_agent_fleetgraph_context',
  summary: 'Get FleetGraph agent context',
  description: 'Returns the OAuth-visible FleetGraph workspace and optional document context used by the first-party agent.',
  tags: ['Agent'],
  requiredScope: null,
  requiredScopes: ['documents:read', 'issues:read', 'sprints:read'],
  authRequired: true,
  schemas: {
    query: PublicAgentFleetGraphContextQuerySchema,
    response: PublicAgentFleetGraphContextResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing required read scopes' },
    { status: 400, code: 'validation_failed', description: 'Query parameters are invalid' },
  ],
  paginated: false,
});

export const publicAgentFleetGraphProactiveCandidatesRoute = definePublicRoute({
  method: 'GET',
  path: '/agent/fleetgraph/proactive-candidates',
  operationId: 'list_public_agent_fleetgraph_proactive_candidates',
  summary: 'List FleetGraph proactive candidates',
  description: 'Lists OAuth-visible proactive risk candidates used by the first-party FleetGraph agent.',
  tags: ['Agent'],
  requiredScope: 'issues:read',
  authRequired: true,
  schemas: {
    response: PublicAgentFleetGraphProactiveCandidatesResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing required read scopes' },
  ],
  paginated: false,
});

export const publicAgentFleetGraphUseCaseContextRoute = definePublicRoute({
  method: 'GET',
  path: '/agent/fleetgraph/use-case-context',
  operationId: 'get_public_agent_fleetgraph_use_case_context',
  summary: 'Get FleetGraph on-demand use-case context',
  description: 'Returns OAuth-visible specialized context for first-party FleetGraph on-demand weekly, retro, and director reads.',
  tags: ['Agent'],
  requiredScope: null,
  requiredScopes: ['documents:read', 'issues:read', 'sprints:read'],
  authRequired: true,
  schemas: {
    query: PublicAgentFleetGraphUseCaseContextQuerySchema,
    response: PublicAgentFleetGraphUseCaseContextResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing required read scopes' },
    { status: 400, code: 'validation_failed', description: 'Query parameters are invalid' },
  ],
  paginated: false,
});

export const publicDocumentsListRoute = definePublicRoute({
  method: 'GET',
  path: '/documents',
  operationId: 'list_public_documents',
  summary: 'List public documents',
  description: 'Lists active workspace-visible wiki documents visible through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:read',
  authRequired: true,
  schemas: {
    query: PublicDocumentsQuerySchema,
    response: PublicDocumentsListResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:read',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Query parameters are invalid',
    },
  ],
  paginated: true,
});

export const publicDocumentGetRoute = definePublicRoute({
  method: 'GET',
  path: '/documents/:id',
  operationId: 'get_public_document',
  summary: 'Get public document',
  description: 'Gets an active workspace-visible wiki document through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:read',
  authRequired: true,
  schemas: {
    params: PublicDocumentIdParamsSchema,
    response: PublicDocumentSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:read',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Document is not available through the public API',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters are invalid',
    },
  ],
  paginated: false,
});

export const publicDocumentCreateRoute = definePublicRoute({
  method: 'POST',
  path: '/documents',
  operationId: 'create_public_document',
  summary: 'Create public document',
  description: 'Creates a workspace-visible wiki document through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:write',
  authRequired: true,
  successStatus: 201,
  schemas: {
    body: CreatePublicDocumentBodySchema,
    response: PublicDocumentSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:write',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Request body is invalid',
    },
  ],
  paginated: false,
});

export const publicIssuesListRoute = definePublicRoute({
  method: 'GET',
  path: '/issues',
  operationId: 'list_public_issues',
  summary: 'List public issues',
  description: 'Lists active workspace-visible issues through the public API.',
  tags: ['Issues'],
  requiredScope: 'issues:read',
  authRequired: true,
  schemas: {
    query: PublicIssuesQuerySchema,
    response: PublicIssuesListResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing issues:read' },
    { status: 400, code: 'validation_failed', description: 'Query parameters are invalid' },
  ],
  paginated: true,
});

export const publicIssueGetRoute = definePublicRoute({
  method: 'GET',
  path: '/issues/:id',
  operationId: 'get_public_issue',
  summary: 'Get public issue',
  description: 'Gets an active workspace-visible issue through the public API.',
  tags: ['Issues'],
  requiredScope: 'issues:read',
  authRequired: true,
  schemas: {
    params: PublicIssueIdParamsSchema,
    response: PublicIssueSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing issues:read' },
    { status: 404, code: 'not_found', description: 'Issue is not available through the public API' },
    { status: 400, code: 'validation_failed', description: 'Route parameters are invalid' },
  ],
  paginated: false,
});

export const publicIssueCreateRoute = definePublicRoute({
  method: 'POST',
  path: '/issues',
  operationId: 'create_public_issue',
  summary: 'Create public issue',
  description: 'Creates a workspace-visible issue through the public API.',
  tags: ['Issues'],
  requiredScope: 'issues:write',
  authRequired: true,
  successStatus: 201,
  schemas: {
    body: CreatePublicIssueBodySchema,
    response: PublicIssueSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing issues:write' },
    { status: 400, code: 'validation_failed', description: 'Request body is invalid' },
  ],
  paginated: false,
});

export const publicIssueUpdateRoute = definePublicRoute({
  method: 'PATCH',
  path: '/issues/:id',
  operationId: 'update_public_issue',
  summary: 'Update public issue',
  description: 'Updates an active workspace-visible issue through the public API.',
  tags: ['Issues'],
  requiredScope: 'issues:write',
  authRequired: true,
  schemas: {
    params: PublicIssueIdParamsSchema,
    body: UpdatePublicIssueBodySchema,
    response: PublicIssueSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing issues:write' },
    { status: 404, code: 'not_found', description: 'Issue is not available through the public API' },
    { status: 409, code: 'validation_failed', description: 'Issue workflow precondition failed' },
    { status: 400, code: 'validation_failed', description: 'Route parameters or request body are invalid' },
  ],
  paginated: false,
});

export const publicIssueStatusRoute = definePublicRoute({
  method: 'PATCH',
  path: '/issues/:id/status',
  operationId: 'update_public_issue_status',
  summary: 'Update public issue status',
  description: 'Updates issue workflow status through the public API.',
  tags: ['Issues'],
  requiredScope: 'issues:write',
  authRequired: true,
  schemas: {
    params: PublicIssueIdParamsSchema,
    body: UpdatePublicIssueStatusBodySchema,
    response: PublicIssueSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing issues:write' },
    { status: 404, code: 'not_found', description: 'Issue is not available through the public API' },
    { status: 409, code: 'validation_failed', description: 'Issue workflow precondition failed' },
    { status: 400, code: 'validation_failed', description: 'Route parameters or request body are invalid' },
  ],
  paginated: false,
});

export const publicIssueAssignRoute = definePublicRoute({
  method: 'POST',
  path: '/issues/:id/assign',
  operationId: 'assign_public_issue',
  summary: 'Assign public issue',
  description: 'Assigns an active workspace issue if it is still unassigned.',
  tags: ['Issues'],
  requiredScope: 'issues:write',
  authRequired: true,
  schemas: {
    params: PublicIssueIdParamsSchema,
    body: AssignPublicIssueBodySchema,
    response: AssignedPublicIssueSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing issues:write',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Issue is not available through the public API',
    },
    {
      status: 409,
      code: 'validation_failed',
      description: 'Issue assignment precondition failed',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters or request body are invalid',
    },
  ],
  paginated: false,
});

export const publicSprintsListRoute = definePublicRoute({
  method: 'GET',
  path: '/sprints',
  operationId: 'list_public_sprints',
  summary: 'List public sprints',
  description: 'Lists active workspace-visible sprints through the public API.',
  tags: ['Sprints'],
  requiredScope: 'sprints:read',
  authRequired: true,
  schemas: {
    query: PublicSprintsQuerySchema,
    response: PublicSprintsListResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing sprints:read' },
    { status: 400, code: 'validation_failed', description: 'Query parameters are invalid' },
  ],
  paginated: true,
});

export const publicSprintGetRoute = definePublicRoute({
  method: 'GET',
  path: '/sprints/:id',
  operationId: 'get_public_sprint',
  summary: 'Get public sprint',
  description: 'Gets an active workspace-visible sprint through the public API.',
  tags: ['Sprints'],
  requiredScope: 'sprints:read',
  authRequired: true,
  schemas: {
    params: PublicSprintIdParamsSchema,
    response: PublicSprintSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing sprints:read' },
    { status: 404, code: 'not_found', description: 'Sprint is not available through the public API' },
    { status: 400, code: 'validation_failed', description: 'Route parameters are invalid' },
  ],
  paginated: false,
});

export const publicSprintStartRoute = definePublicRoute({
  method: 'POST',
  path: '/sprints/:id/start',
  operationId: 'start_public_sprint',
  summary: 'Start public sprint',
  description: 'Starts a planning sprint and snapshots its current issue scope.',
  tags: ['Sprints'],
  requiredScope: 'sprints:write',
  authRequired: true,
  schemas: {
    params: PublicSprintIdParamsSchema,
    response: PublicSprintTransitionResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing sprints:write' },
    { status: 404, code: 'not_found', description: 'Sprint is not available through the public API' },
    { status: 400, code: 'validation_failed', description: 'Sprint transition or route parameters are invalid' },
  ],
  paginated: false,
});

export const publicSprintCompleteRoute = definePublicRoute({
  method: 'POST',
  path: '/sprints/:id/complete',
  operationId: 'complete_public_sprint',
  summary: 'Complete public sprint',
  description: 'Completes a public sprint.',
  tags: ['Sprints'],
  requiredScope: 'sprints:write',
  authRequired: true,
  schemas: {
    params: PublicSprintIdParamsSchema,
    response: PublicSprintTransitionResponseSchema,
  },
  errorResponses: [
    { status: 401, code: 'missing_bearer', description: 'OAuth bearer token is missing' },
    { status: 403, code: 'forbidden', description: 'OAuth token is missing sprints:write' },
    { status: 404, code: 'not_found', description: 'Sprint is not available through the public API' },
    { status: 400, code: 'validation_failed', description: 'Sprint transition or route parameters are invalid' },
  ],
  paginated: false,
});

export const publicWebhookCreateRoute = definePublicRoute({
  method: 'POST',
  path: '/webhooks',
  operationId: 'create_public_webhook',
  summary: 'Create webhook subscription',
  description: 'Creates a webhook subscription and returns the raw signing secret exactly once.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  successStatus: 201,
  schemas: {
    body: CreatePublicWebhookSubscriptionBodySchema,
    response: CreatedPublicWebhookSubscriptionSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Request body or webhook target is invalid',
    },
  ],
  paginated: false,
});

export const publicWebhooksListRoute = definePublicRoute({
  method: 'GET',
  path: '/webhooks',
  operationId: 'list_public_webhooks',
  summary: 'List webhook subscriptions',
  description: 'Lists webhook subscriptions for the authenticated workspace.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  schemas: {
    query: PublicWebhookSubscriptionsQuerySchema,
    response: PublicWebhookSubscriptionsListResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Query parameters are invalid',
    },
  ],
  paginated: true,
});

export const publicWebhookUpdateRoute = definePublicRoute({
  method: 'PATCH',
  path: '/webhooks/:id',
  operationId: 'update_public_webhook',
  summary: 'Update webhook subscription',
  description: 'Updates a webhook subscription target URL, event types, or active flag for the authenticated OAuth app.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  schemas: {
    params: PublicWebhookIdParamsSchema,
    body: UpdatePublicWebhookSubscriptionBodySchema,
    response: PublicWebhookSubscriptionSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Webhook subscription was not found',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Request body, route parameters, or webhook target is invalid',
    },
  ],
  paginated: false,
});

export const publicWebhookDeleteRoute = definePublicRoute({
  method: 'DELETE',
  path: '/webhooks/:id',
  operationId: 'delete_public_webhook',
  summary: 'Delete webhook subscription',
  description: 'Deletes a webhook subscription for the authenticated OAuth app.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  successStatus: 204,
  schemas: {
    params: PublicWebhookIdParamsSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Webhook subscription was not found',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters are invalid',
    },
  ],
  paginated: false,
});

export const publicWebhookRotateRoute = definePublicRoute({
  method: 'POST',
  path: '/webhooks/:id/rotate',
  operationId: 'rotate_public_webhook_signing_secret',
  summary: 'Rotate webhook signing secret',
  description: 'Rotates a webhook subscription signing secret and returns the raw new secret exactly once.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  schemas: {
    params: PublicWebhookIdParamsSchema,
    response: CreatedPublicWebhookSubscriptionSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Webhook subscription was not found',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters are invalid',
    },
  ],
  paginated: false,
});

export const publicWebhookDeliveriesListRoute = definePublicRoute({
  method: 'GET',
  path: '/webhooks/deliveries',
  operationId: 'list_public_webhook_deliveries',
  summary: 'List webhook deliveries',
  description: 'Lists webhook delivery attempts for the authenticated workspace.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  schemas: {
    query: PublicWebhookDeliveriesQuerySchema,
    response: PublicWebhookDeliveriesListResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Query parameters are invalid',
    },
  ],
  paginated: true,
});

export const publicWebhookDeliveryReplayRoute = definePublicRoute({
  method: 'POST',
  path: '/webhooks/deliveries/:id/replay',
  operationId: 'replay_public_webhook_delivery',
  summary: 'Replay webhook delivery',
  description: 'Replays a webhook delivery with the original event idempotency key and recorded signing secret version.',
  tags: ['Webhooks'],
  requiredScope: 'webhooks:manage',
  authRequired: true,
  schemas: {
    params: PublicWebhookDeliveryIdParamsSchema,
    response: PublicWebhookDeliverySchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing webhooks:manage',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Webhook delivery was not found',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters are invalid',
    },
  ],
  paginated: false,
});

router.get(
  publicAgentFleetGraphContextRoute.path,
  oauthBearerMiddleware,
  requireScopes(['documents:read', 'issues:read', 'sprints:read']),
  validatePublicRequest(publicAgentFleetGraphContextRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }
      const query = req.query as unknown as z.infer<typeof PublicAgentFleetGraphContextQuerySchema>;
      const snapshot = await getFleetGraphAgentContextSnapshot({
        workspaceId: publicAuth.workspace.id,
        documentId: query.document_id,
        publicVisibleOnly: true,
      });

      res.json(snapshot);
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicAgentFleetGraphProactiveCandidatesRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:read'),
  validatePublicRequest(publicAgentFleetGraphProactiveCandidatesRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      res.json({
        data: await getFleetGraphProactiveCandidates(publicAuth.workspace.id, {
          publicVisibleOnly: true,
        }),
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicAgentFleetGraphUseCaseContextRoute.path,
  oauthBearerMiddleware,
  requireScopes(['documents:read', 'issues:read', 'sprints:read']),
  validatePublicRequest(publicAgentFleetGraphUseCaseContextRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }
      const query = req.query as unknown as z.infer<typeof PublicAgentFleetGraphUseCaseContextQuerySchema>;

      res.json({
        context: await getFleetGraphAgentUseCaseContext({
          workspaceId: publicAuth.workspace.id,
          documentId: query.document_id,
          useCase: query.use_case,
          userMessage: query.user_message,
          publicVisibleOnly: true,
        }),
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicDocumentsListRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:read'),
  validatePublicRequest(publicDocumentsListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicDocumentsQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await DocumentService.listPublicWikiDocuments({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        cursor,
      });

      res.json({
        data: page.documents.map(toPublicDocumentDto),
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicDocumentGetRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:read'),
  validatePublicRequest(publicDocumentGetRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const doc = await DocumentService.getVisibleDocument({
        id: String(req.params.id),
        userId: publicAuth.user.id,
        workspaceId: publicAuth.workspace.id,
      });

      if (!isPublicDocument(doc)) {
        next(new ApiError('not_found', 'Document not found'));
        return;
      }

      res.json(toPublicDocumentDto(doc));
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicDocumentCreateRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:write'),
  validatePublicRequest(publicDocumentCreateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof CreatePublicDocumentBodySchema>;
      const doc = await DocumentService.createWikiDocument({
        userId: publicAuth.user.id,
        workspaceId: publicAuth.workspace.id,
        title: body.title,
        visibility: 'workspace',
        content: body.content,
      });

      res.status(201).json(toPublicDocumentDto(doc));
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicIssuesListRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:read'),
  validatePublicRequest(publicIssuesListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicIssuesQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await PublicIssueService.list({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        cursor,
        state: query.state,
        priority: query.priority,
        assigneeId: query.assignee_id === 'unassigned' ? null : query.assignee_id,
      });

      res.json({
        data: page.issues,
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicIssueCreateRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:write'),
  validatePublicRequest(publicIssueCreateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof CreatePublicIssueBodySchema>;
      const issue = await PublicIssueService.create({
        workspaceId: publicAuth.workspace.id,
        actorUserId: publicAuth.user.id,
        automatedBy: publicAuth.app.clientId,
        title: body.title,
        state: body.state,
        priority: body.priority,
        assigneeId: body.assignee_id,
        estimate: body.estimate,
        content: body.content,
        belongsTo: body.belongs_to,
      });

      res.status(201).json(issue);
    } catch (error) {
      next(toPublicIssueError(error));
    }
  }
);

router.patch(
  publicIssueStatusRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:write'),
  validatePublicRequest(publicIssueStatusRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof UpdatePublicIssueStatusBodySchema>;
      const issue = await PublicIssueService.updateStatus({
        workspaceId: publicAuth.workspace.id,
        issueId: String(req.params.id),
        actorUserId: publicAuth.user.id,
        automatedBy: publicAuth.app.clientId,
        state: body.state,
      });

      res.json(issue);
    } catch (error) {
      next(toPublicIssueError(error));
    }
  }
);

router.post(
  publicIssueAssignRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:write'),
  validatePublicRequest(publicIssueAssignRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof AssignPublicIssueBodySchema>;
      const issue = await assignIssueAssignee({
        workspaceId: publicAuth.workspace.id,
        issueId: String(req.params.id),
        assigneeId: body.assignee_id,
        actorUserId: publicAuth.user.id,
        automatedBy: publicAuth.app.clientId,
        publicOnly: true,
      });

      res.json(issue);
    } catch (error) {
      next(toPublicIssueError(error));
    }
  }
);

router.patch(
  publicIssueUpdateRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:write'),
  validatePublicRequest(publicIssueUpdateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof UpdatePublicIssueBodySchema>;
      const issue = await PublicIssueService.update({
        workspaceId: publicAuth.workspace.id,
        issueId: String(req.params.id),
        actorUserId: publicAuth.user.id,
        automatedBy: publicAuth.app.clientId,
        expectedUpdatedAt: body.expected_updated_at,
        title: body.title,
        state: body.state,
        priority: body.priority,
        assigneeId: body.assignee_id,
        estimate: body.estimate,
        content: body.content,
        belongsTo: body.belongs_to,
      });

      res.json(issue);
    } catch (error) {
      next(toPublicIssueError(error));
    }
  }
);

router.get(
  publicIssueGetRoute.path,
  oauthBearerMiddleware,
  requireScope('issues:read'),
  validatePublicRequest(publicIssueGetRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const issue = await PublicIssueService.get({
        workspaceId: publicAuth.workspace.id,
        issueId: String(req.params.id),
      });
      if (!issue) {
        next(new ApiError('not_found', 'Issue not found'));
        return;
      }

      res.json(issue);
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicSprintsListRoute.path,
  oauthBearerMiddleware,
  requireScope('sprints:read'),
  validatePublicRequest(publicSprintsListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicSprintsQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await SprintService.list({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        cursor,
        status: query.status,
      });

      res.json({
        data: page.sprints,
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicSprintStartRoute.path,
  oauthBearerMiddleware,
  requireScope('sprints:write'),
  validatePublicRequest(publicSprintStartRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const result = await SprintService.start({
        workspaceId: publicAuth.workspace.id,
        sprintId: String(req.params.id),
        actorUserId: publicAuth.user.id,
      });

      res.json({ ...result.sprint, snapshot_issue_count: result.snapshot_issue_count });
    } catch (error) {
      next(toPublicSprintError(error));
    }
  }
);

router.post(
  publicSprintCompleteRoute.path,
  oauthBearerMiddleware,
  requireScope('sprints:write'),
  validatePublicRequest(publicSprintCompleteRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const result = await SprintService.complete({
        workspaceId: publicAuth.workspace.id,
        sprintId: String(req.params.id),
        actorUserId: publicAuth.user.id,
      });

      res.json(result.sprint);
    } catch (error) {
      next(toPublicSprintError(error));
    }
  }
);

router.get(
  publicSprintGetRoute.path,
  oauthBearerMiddleware,
  requireScope('sprints:read'),
  validatePublicRequest(publicSprintGetRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const sprint = await SprintService.get({
        workspaceId: publicAuth.workspace.id,
        sprintId: String(req.params.id),
      });
      if (!sprint) {
        next(new ApiError('not_found', 'Sprint not found'));
        return;
      }

      res.json(sprint);
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicWebhookCreateRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookCreateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof CreatePublicWebhookSubscriptionBodySchema>;
      const subscription = await WebhookService.createSubscription({
        workspaceId: publicAuth.workspace.id,
        oauthAppId: publicAuth.app.id,
        userId: publicAuth.user.id,
        targetUrl: body.target_url,
        eventTypes: body.event_types,
      });

      res.status(201).json(subscription);
    } catch (error) {
      next(toWebhookValidationError(error));
    }
  }
);

router.get(
  publicWebhooksListRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhooksListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicWebhookSubscriptionsQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await WebhookService.listSubscriptionsPage({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        cursor,
        scope: { oauthAppId: publicAuth.app.id },
      });

      res.json({
        data: page.subscriptions,
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.patch(
  publicWebhookUpdateRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookUpdateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof UpdatePublicWebhookSubscriptionBodySchema>;
      const subscription = await WebhookService.updateSubscription({
        workspaceId: publicAuth.workspace.id,
        subscriptionId: String(req.params.id),
        targetUrl: body.target_url,
        eventTypes: body.event_types,
        active: body.active,
        scope: { oauthAppId: publicAuth.app.id },
      });
      if (!subscription) {
        next(new ApiError('not_found', 'Webhook subscription not found'));
        return;
      }

      res.json(subscription);
    } catch (error) {
      next(toWebhookValidationError(error));
    }
  }
);

router.delete(
  publicWebhookDeleteRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookDeleteRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const deleted = await WebhookService.deleteSubscription(
        publicAuth.workspace.id,
        String(req.params.id),
        { oauthAppId: publicAuth.app.id }
      );
      if (!deleted) {
        next(new ApiError('not_found', 'Webhook subscription not found'));
        return;
      }

      res.status(204).end();
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicWebhookRotateRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookRotateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const rotated = await WebhookService.rotateSigningSecret(
        publicAuth.workspace.id,
        String(req.params.id),
        { oauthAppId: publicAuth.app.id }
      );
      if (!rotated) {
        next(new ApiError('not_found', 'Webhook subscription not found'));
        return;
      }

      res.json(rotated);
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicWebhookDeliveriesListRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookDeliveriesListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicWebhookDeliveriesQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await WebhookService.listDeliveriesPage({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        statuses: query.status,
        eventTypes: query.event_type,
        createdAfter: query.created_after ? new Date(query.created_after) : undefined,
        createdBefore: query.created_before ? new Date(query.created_before) : undefined,
        cursor,
        scope: { oauthAppId: publicAuth.app.id },
      });

      res.json({
        data: page.deliveries,
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicWebhookDeliveryReplayRoute.path,
  oauthBearerMiddleware,
  requireScope('webhooks:manage'),
  validatePublicRequest(publicWebhookDeliveryReplayRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const replayed = await WebhookService.replayDelivery(
        publicAuth.workspace.id,
        String(req.params.id),
        { oauthAppId: publicAuth.app.id }
      );
      if (!replayed) {
        next(new ApiError('not_found', 'Webhook delivery not found'));
        return;
      }

      res.json(replayed);
    } catch (error) {
      next(error);
    }
  }
);

export function publicRouteNotFound(_req: Request, _res: Response, next: NextFunction): void {
  next(new ApiError('not_found', 'Public API route not found'));
}

router.use(publicRouteNotFound);

router.use(publicErrorMiddleware);

export const publicV1Routes = publicRouteRegistry.list();

export default router;

function isPublicDocument(doc: any): boolean {
  return Boolean(doc)
    && doc.document_type === 'wiki'
    && doc.visibility === 'workspace'
    && doc.archived_at === null
    && doc.deleted_at === null;
}

function toPublicDocumentDto(doc: any): z.infer<typeof PublicDocumentSchema> {
  return {
    id: doc.id,
    document_type: 'wiki',
    title: doc.title,
    content: doc.content ?? null,
    created_at: new Date(doc.created_at).toISOString(),
    updated_at: new Date(doc.updated_at).toISOString(),
  };
}

function toWebhookValidationError(error: unknown): unknown {
  if (error instanceof Error && (
    error.message.startsWith('Webhook target_url')
    || error.message.startsWith('Unsupported webhook event type')
    || error.message.startsWith('At least one webhook event type')
  )) {
    return new ApiError('validation_failed', error.message);
  }
  return error;
}

function toPublicIssueError(error: unknown): unknown {
  if (error instanceof IssueServiceError) {
    if (error.statusCode === 404) {
      return new ApiError('not_found', 'Issue not found', {
        details: { service_code: error.code, ...error.details },
      });
    }

    if (error.statusCode === 409) {
      return new ApiError('validation_failed', error.message, {
        status: 409,
        details: { service_code: error.code, ...error.details },
      });
    }

    if (error.statusCode === 400) {
      return new ApiError('validation_failed', error.message, {
        details: { service_code: error.code, ...error.details },
      });
    }
  }

  return error;
}

function toPublicSprintError(error: unknown): unknown {
  if (error instanceof SprintServiceError) {
    if (error.statusCode === 404) {
      return new ApiError('not_found', 'Sprint not found', {
        details: { service_code: error.code },
      });
    }

    if (error.statusCode === 400) {
      return new ApiError('validation_failed', error.message, {
        details: { service_code: error.code },
      });
    }
  }

  return error;
}
