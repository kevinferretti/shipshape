// Shared constants
export const HTTP_STATUS = {
  OK: 200,
  CREATED: 201,
  NO_CONTENT: 204,
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  INTERNAL_SERVER_ERROR: 500,
} as const;

export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  ALREADY_EXISTS: 'ALREADY_EXISTS',
} as const;

// Session timeout in milliseconds (15 minutes idle timeout)
export const SESSION_TIMEOUT_MS = 15 * 60 * 1000;

// Absolute session timeout (12 hours) - NIST SP 800-63B-4 AAL2 requirement
export const ABSOLUTE_SESSION_TIMEOUT_MS = 12 * 60 * 60 * 1000;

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

export const PUBLIC_SCOPE_DEFINITIONS = [
  {
    name: 'documents:read',
    resource: 'documents',
    action: 'read',
    description: 'Read workspace-visible public document resources.',
  },
  {
    name: 'documents:write',
    resource: 'documents',
    action: 'write',
    description: 'Create and update public document resources.',
  },
  {
    name: 'issues:read',
    resource: 'issues',
    action: 'read',
    description: 'Read public issue resources.',
  },
  {
    name: 'issues:write',
    resource: 'issues',
    action: 'write',
    description: 'Create and update public issue resources.',
  },
  {
    name: 'sprints:read',
    resource: 'sprints',
    action: 'read',
    description: 'Read public sprint resources.',
  },
  {
    name: 'sprints:write',
    resource: 'sprints',
    action: 'write',
    description: 'Create and update public sprint resources.',
  },
  {
    name: 'webhooks:manage',
    resource: 'webhooks',
    action: 'manage',
    description: 'Manage public webhook subscriptions.',
  },
] as const;

export type PublicScopeDefinition = typeof PUBLIC_SCOPE_DEFINITIONS[number];
export type PublicScope = PublicScopeDefinition['name'];
