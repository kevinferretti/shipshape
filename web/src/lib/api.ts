// In development, Vite proxy handles /api routes (see vite.config.ts)
// In production, use VITE_API_URL or relative URLs
const API_URL = import.meta.env.VITE_API_URL ?? '';

interface ApiResponse<T> {
  success: boolean;
  data?: T;
  meta?: {
    rate_limit?: PublicApiRateLimitDiagnostics;
  };
  error?: {
    code: string;
    message: string;
  };
}

export interface PublicApiRateLimitDiagnostics {
  limit: number | null;
  remaining: number | null;
  reset_seconds: number | null;
  policy: string | null;
}

// CSRF token cache for state-changing requests
let csrfToken: string | null = null;

// Helper: Check if response has JSON content type
function isJsonResponse(response: Response): boolean {
  const contentType = response.headers.get('content-type');
  return contentType?.includes('application/json') ?? false;
}

/**
 * Handle session expiration - redirect to login with expired=true flag
 *
 * IMPORTANT: Only call this for actual session expiration (SESSION_EXPIRED error code),
 * NOT for missing sessions (UNAUTHORIZED). Fresh visitors with no session should get
 * a clean redirect via ProtectedRoute without the "session expired" message.
 *
 * The expired=true flag triggers the yellow "session expired" modal on the login page.
 * Fresh visitors shouldn't see this - it would be confusing UX.
 *
 * Returns `never` because it always redirects or throws.
 */
function handleSessionExpired(): never {
  // Don't redirect to login when offline - let TanStack Query handle retries
  if (!navigator.onLine) {
    throw new Error('Network offline - request failed');
  }
  // Don't redirect on public routes like /invite - they work without authentication
  if (window.location.pathname.startsWith('/invite')) {
    throw new Error('Session check failed - continuing on public route');
  }
  if (window.location.pathname !== '/login') {
    const returnTo = encodeURIComponent(
      window.location.pathname + window.location.search + window.location.hash
    );
    window.location.href = `/login?expired=true&returnTo=${returnTo}`;
  }
  // Throw to satisfy TypeScript's `never` type (redirect is async)
  throw new Error('Session expired - redirecting to login');
}

async function ensureCsrfToken(): Promise<string> {
  if (!csrfToken) {
    const response = await fetch(`${API_URL}/api/csrf-token`, {
      credentials: 'include',
    });
    if (!response.ok || !isJsonResponse(response)) {
      // Session likely expired - redirect to login
      if (response.status === 401 || response.status === 403) {
        handleSessionExpired(); // never returns
      }
      throw new Error('Failed to get CSRF token');
    }
    const data = await response.json();
    csrfToken = data.token;
  }
  return csrfToken!;
}

// Clear CSRF token on logout or session change
export function clearCsrfToken(): void {
  csrfToken = null;
}

// Simple helpers that return Response objects (for contexts that need res.ok checks)
async function fetchWithCsrf(
  endpoint: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  body?: object
): Promise<Response> {
  const token = await ensureCsrfToken();
  const res = await fetch(`${API_URL}${endpoint}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': token,
    },
    credentials: 'include',
    body: body ? JSON.stringify(body) : undefined,
  });

  const isJson = isJsonResponse(res);

  // CloudFront intercepts 403s and returns HTML - detect and redirect to login
  if (res.status === 403 && !isJson) {
    handleSessionExpired(); // never returns
  }

  // If CSRF token invalid (403 with JSON), retry once
  if (res.status === 403 && isJson) {
    clearCsrfToken();
    const newToken = await ensureCsrfToken();
    return fetch(`${API_URL}${endpoint}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': newToken,
      },
      credentials: 'include',
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  return res;
}

export async function apiGet(endpoint: string): Promise<Response> {
  const res = await fetch(`${API_URL}${endpoint}`, {
    credentials: 'include',
  });

  // Handle session expiration - redirect to login
  if (res.status === 401) {
    handleSessionExpired(); // never returns
  }

  // Check for non-JSON response (CloudFront HTML interception)
  // This can happen when:
  // 1. CDN serves HTML error page for non-existent routes
  // 2. Session expired and CloudFront returns login page
  // 3. Route misconfiguration serving index.html for API routes
  if (!isJsonResponse(res)) {
    // Non-200 + non-JSON = likely session issue (CloudFront 403 interception)
    if (res.status !== 200) {
      handleSessionExpired(); // never returns
    }
    // 200 + non-JSON = likely routing/CDN misconfiguration
    // Don't redirect to login (not a session issue), throw error for React Query to handle
    throw new Error(`API returned HTML instead of JSON for ${endpoint}. This may indicate a routing or CDN configuration issue.`);
  }

  return res;
}

export async function apiPost(endpoint: string, body?: object): Promise<Response> {
  return fetchWithCsrf(endpoint, 'POST', body);
}

export async function apiPatch(endpoint: string, body: object): Promise<Response> {
  return fetchWithCsrf(endpoint, 'PATCH', body);
}

export async function apiDelete(endpoint: string, body?: object): Promise<Response> {
  return fetchWithCsrf(endpoint, 'DELETE', body);
}

async function request<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };

  // Add CSRF token for state-changing requests
  const method = options.method?.toUpperCase() || 'GET';
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const token = await ensureCsrfToken();
    headers['X-CSRF-Token'] = token;
  }

  const response = await fetch(`${API_URL}${endpoint}`, {
    ...options,
    credentials: 'include',
    headers,
  });

  // CloudFront may intercept errors and return HTML - detect and redirect
  if (!isJsonResponse(response)) {
    // On public routes like /invite, return error response instead of redirecting
    if (window.location.pathname.startsWith('/invite')) {
      return {
        success: false,
        error: { code: 'NETWORK_ERROR', message: 'Server returned non-JSON response' },
      } as ApiResponse<T>;
    }
    handleSessionExpired(); // never returns
  }

  const data: ApiResponse<T> = await response.json();

  // Handle session expiration - redirect to login with expired=true
  // Only for SESSION_EXPIRED (actual expiration), not UNAUTHORIZED (no session existed)
  // Skip for public routes like /invite where 401 is expected for unauthenticated users
  if (response.status === 401) {
    if (data.error?.code === 'SESSION_EXPIRED') {
      if (!window.location.pathname.startsWith('/invite')) {
        handleSessionExpired(); // never returns - shows "session expired" message
      }
    }
    // UNAUTHORIZED (no session) just returns error - ProtectedRoute will redirect without expired message
    return data;
  }

  // If CSRF token is invalid, clear and retry once
  if (response.status === 403 && data.error?.code === 'CSRF_ERROR') {
    clearCsrfToken();
    const newToken = await ensureCsrfToken();
    headers['X-CSRF-Token'] = newToken;
    const retryResponse = await fetch(`${API_URL}${endpoint}`, {
      ...options,
      credentials: 'include',
      headers,
    });
    if (!isJsonResponse(retryResponse)) {
      handleSessionExpired(); // never returns
    }
    return retryResponse.json();
  }

  return data;
}

async function publicApiRequest<T>(
  endpoint: string,
  token: string,
  options: RequestInit = {}
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(options.headers as Record<string, string>),
  };

  const response = await fetch(`${API_URL}/api/v1${endpoint}`, {
    ...options,
    headers,
  });

  const meta = { rate_limit: readPublicRateLimitDiagnostics(response.headers) };

  if (response.status === 204) {
    return { success: true, meta } as ApiResponse<T>;
  }

  if (!isJsonResponse(response)) {
    return {
      success: false,
      meta,
      error: { code: 'NETWORK_ERROR', message: 'Server returned non-JSON response' },
    };
  }

  const data = await response.json();
  if (!response.ok) {
    return {
      success: false,
      meta,
      error: {
        code: String(data.code ?? 'PUBLIC_API_ERROR'),
        message: String(data.message ?? 'Public API request failed'),
      },
    };
  }

  return { success: true, data, meta };
}

function readPublicRateLimitDiagnostics(headers: Headers): PublicApiRateLimitDiagnostics {
  return {
    limit: parseNullableInteger(headers.get('X-RateLimit-Limit') ?? headers.get('RateLimit-Limit')),
    remaining: parseNullableInteger(headers.get('X-RateLimit-Remaining') ?? headers.get('RateLimit-Remaining')),
    reset_seconds: parseNullableInteger(headers.get('X-RateLimit-Reset') ?? headers.get('RateLimit-Reset')),
    policy: headers.get('RateLimit-Policy'),
  };
}

function parseNullableInteger(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// Types for workspace management
export interface Workspace {
  id: string;
  name: string;
  sprintStartDate?: string;
  fleetGraphPollingEnabled?: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FleetGraphSettings {
  polling_enabled: boolean;
  scheduler_enabled: boolean;
  effective_polling_enabled: boolean;
  poll_interval_ms: number;
  openai_configured: boolean;
  langsmith_configured: boolean;
  model: string;
  scheduler_concurrency: number;
  trace_sharing_enabled: boolean;
}

export interface WorkspaceMembership {
  id: string;
  workspaceId: string;
  userId: string;
  role: 'admin' | 'member';
  personDocumentId: string | null;
  createdAt: string;
}

export interface WorkspaceInvite {
  id: string;
  workspaceId: string;
  email: string;
  x509SubjectDn: string | null;
  token: string;
  role: 'admin' | 'member';
  expiresAt: string;
  createdAt: string;
}

export interface DeveloperOAuthApp {
  id: string;
  name: string;
  client_id: string;
  client_type: 'confidential' | 'public';
  redirect_uris: string[];
  requested_scopes: string[];
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeveloperOAuthAppWithSecret extends DeveloperOAuthApp {
  client_secret?: string;
  warning?: string;
}

export interface DeveloperDogfoodToken {
  access_token: string;
  token_type: 'Bearer';
  expires_at: string;
  scopes: string[];
}

export interface DeveloperOAuthScope {
  name: string;
  resource: string;
  action: string;
  description: string;
}

export interface DeveloperWebhookSubscription {
  id: string;
  target_url: string;
  event_types: string[];
  active: boolean;
  signing_secret_fingerprint: string;
  signing_secret_version: number;
  created_at: string;
  updated_at: string;
}

export interface DeveloperWebhookSubscriptionWithSecret extends DeveloperWebhookSubscription {
  signing_secret: string;
  warning: string;
}

export interface DeveloperWebhookEventType {
  type: string;
  schema_version: number;
}

export interface DeveloperWebhookSubscriptionUpdate {
  target_url?: string;
  event_types?: string[];
  active?: boolean;
}

export type DeveloperWebhookDeliveryStatus = 'pending' | 'success' | 'failed' | 'dlq';

export interface DeveloperWebhookDeliveryAttempt {
  id: string;
  attempt_number: number;
  status: DeveloperWebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  completed_at: string | null;
}

export interface DeveloperWebhookDelivery {
  id: string;
  webhook_subscription_id: string;
  webhook_event_id: string;
  platform_event_id: string;
  idempotency_key: string;
  event_type: string;
  signing_secret_version: number;
  attempt_number: number;
  status: DeveloperWebhookDeliveryStatus;
  request_url: string;
  response_status: number | null;
  response_excerpt: string | null;
  error_message: string | null;
  latency_ms: number | null;
  attempted_at: string;
  next_attempt_at: string | null;
  completed_at: string | null;
  attempts: DeveloperWebhookDeliveryAttempt[];
}

export interface DeveloperPublicApiAuditLog {
  id: string;
  workspace_id: string;
  oauth_app_id: string | null;
  app_name: string | null;
  client_id: string | null;
  user_id: string | null;
  user_email: string | null;
  method: string;
  route: string;
  scope: string | null;
  status: number;
  latency_ms: number;
  request_id: string;
  created_at: string;
}

export interface DeveloperPublicApiAuditLogFilters {
  app_id?: string;
  route?: string;
  scope?: string;
  status?: number;
  request_id?: string;
  min_latency_ms?: number;
  max_latency_ms?: number;
  limit?: number;
  cursor?: string;
}

export interface AuditLog {
  id: string;
  workspaceId: string | null;
  actorUserId: string;
  actorName: string;
  actorEmail: string;
  impersonatingUserId: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  details: Record<string, unknown> | null;
  ipAddress: string | null;
  userAgent: string | null;
  createdAt: string;
}

export interface ApiToken {
  id: string;
  name: string;
  token_prefix: string;
  last_used_at: string | null;
  expires_at: string | null;
  is_active: boolean;
  revoked_at: string | null;
  created_at: string;
}

export interface ApiTokenCreateResponse extends ApiToken {
  token: string; // Full token - only returned on creation
  warning: string;
}

export interface WorkspaceMember {
  id: string;
  userId: string;
  email: string;
  name: string;
  role: 'admin' | 'member' | null;
  personDocumentId: string | null;
  joinedAt: string | null;
  isArchived?: boolean;
}

export interface UserInfo {
  id: string;
  email: string;
  name: string;
  isSuperAdmin: boolean;
}

// Accountability item returned by auth endpoints
export interface AccountabilityItem {
  id: string;
  title: string;
  accountability_type: 'standup' | 'weekly_plan' | 'weekly_review' | 'week_start' | 'week_issues' | 'project_plan' | 'project_retro';
  accountability_target_id: string;
  due_date: string | null;
  is_system_generated: boolean;
}

export interface LoginResponse {
  user: UserInfo;
  currentWorkspace: Workspace;
  workspaces: Array<Workspace & { role: 'admin' | 'member' }>;
  pendingAccountabilityItems?: AccountabilityItem[];
}

export interface MeResponse {
  user: UserInfo;
  currentWorkspace: Workspace | null;
  workspaces: Array<Workspace & { role: 'admin' | 'member' }>;
  impersonating?: {
    userId: string;
    userName: string;
  };
  pendingAccountabilityItems?: AccountabilityItem[];
}

export const api = {
  auth: {
    login: (email: string, password: string) =>
      request<LoginResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      }),
    logout: () => {
      clearCsrfToken(); // Clear token on logout
      return request('/api/auth/logout', {
        method: 'POST',
      });
    },
    me: () => request<MeResponse>('/api/auth/me'),
  },

  workspaces: {
    // User-facing workspace operations
    list: () =>
      request<Array<Workspace & { role: 'admin' | 'member' }>>('/api/workspaces'),

    getCurrent: () =>
      request<Workspace>('/api/workspaces/current'),

    switch: (workspaceId: string) =>
      request<{ workspace: Workspace }>(`/api/workspaces/${workspaceId}/switch`, {
        method: 'POST',
      }),

    // Member management (workspace admin)
    getMembers: (workspaceId: string, options?: { includeArchived?: boolean }) => {
      const params = new URLSearchParams();
      if (options?.includeArchived) params.set('includeArchived', 'true');
      const query = params.toString();
      return request<{ members: WorkspaceMember[] }>(`/api/workspaces/${workspaceId}/members${query ? `?${query}` : ''}`);
    },

    addMember: (workspaceId: string, data: { userId?: string; email?: string; role: 'admin' | 'member' }) =>
      request<WorkspaceMembership>(`/api/workspaces/${workspaceId}/members`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    updateMember: (workspaceId: string, userId: string, data: { role: 'admin' | 'member' }) =>
      request<WorkspaceMembership>(`/api/workspaces/${workspaceId}/members/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),

    removeMember: (workspaceId: string, userId: string) =>
      request(`/api/workspaces/${workspaceId}/members/${userId}`, {
        method: 'DELETE',
      }),

    restoreMember: (workspaceId: string, userId: string) =>
      request(`/api/workspaces/${workspaceId}/members/${userId}/restore`, {
        method: 'POST',
      }),

    // Invite management (workspace admin)
    getInvites: (workspaceId: string) =>
      request<{ invites: WorkspaceInvite[] }>(`/api/workspaces/${workspaceId}/invites`),

    createInvite: (workspaceId: string, data: { email: string; x509SubjectDn?: string; role?: 'admin' | 'member' }) =>
      request<{ invite: WorkspaceInvite }>(`/api/workspaces/${workspaceId}/invites`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    revokeInvite: (workspaceId: string, inviteId: string) =>
      request(`/api/workspaces/${workspaceId}/invites/${inviteId}`, {
        method: 'DELETE',
      }),

    // Audit logs (workspace admin)
    getAuditLogs: (workspaceId: string, params?: { limit?: number; offset?: number }) =>
      request<{ logs: AuditLog[] }>(
        `/api/workspaces/${workspaceId}/audit-logs${params ? `?${new URLSearchParams(params as Record<string, string>)}` : ''}`
      ),
  },

  fleetGraph: {
    getSettings: () =>
      request<FleetGraphSettings>('/api/fleetgraph/settings'),

    updateSettings: (data: { polling_enabled: boolean }) =>
      request<FleetGraphSettings>('/api/fleetgraph/settings', {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
  },

  admin: {
    // Super-admin workspace management
    listWorkspaces: (includeArchived = false) =>
      request<{ workspaces: Array<Workspace & { memberCount: number }> }>(`/api/admin/workspaces?archived=${includeArchived}`),

    createWorkspace: (data: { name: string }) =>
      request<{ workspace: Workspace }>('/api/admin/workspaces', {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    updateWorkspace: (workspaceId: string, data: { name?: string }) =>
      request<Workspace>(`/api/admin/workspaces/${workspaceId}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),

    archiveWorkspace: (workspaceId: string) =>
      request<Workspace>(`/api/admin/workspaces/${workspaceId}/archive`, {
        method: 'POST',
      }),

    // Super-admin workspace detail and member management
    getWorkspace: (workspaceId: string) =>
      request<{ workspace: Workspace & { sprintStartDate: string | null } }>(`/api/admin/workspaces/${workspaceId}`),

    getWorkspaceMembers: (workspaceId: string) =>
      request<{ members: Array<{ userId: string; email: string; name: string; role: 'admin' | 'member' }> }>(`/api/admin/workspaces/${workspaceId}/members`),

    getWorkspaceInvites: (workspaceId: string) =>
      request<{ invites: Array<{ id: string; email: string; x509SubjectDn: string | null; role: 'admin' | 'member'; token: string; createdAt: string }> }>(`/api/admin/workspaces/${workspaceId}/invites`),

    createWorkspaceInvite: (workspaceId: string, data: { email: string; x509SubjectDn?: string; role?: 'admin' | 'member' }) =>
      request<{ invite: { id: string; email: string; x509SubjectDn: string | null; role: 'admin' | 'member'; token: string; createdAt: string } }>(`/api/admin/workspaces/${workspaceId}/invites`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    revokeWorkspaceInvite: (workspaceId: string, inviteId: string) =>
      request(`/api/admin/workspaces/${workspaceId}/invites/${inviteId}`, {
        method: 'DELETE',
      }),

    updateWorkspaceMember: (workspaceId: string, userId: string, data: { role: 'admin' | 'member' }) =>
      request<{ role: 'admin' | 'member' }>(`/api/admin/workspaces/${workspaceId}/members/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),

    removeWorkspaceMember: (workspaceId: string, userId: string) =>
      request(`/api/admin/workspaces/${workspaceId}/members/${userId}`, {
        method: 'DELETE',
      }),

    addWorkspaceMember: (workspaceId: string, data: { userId: string; role?: 'admin' | 'member' }) =>
      request<{ member: { userId: string; email: string; name: string; role: 'admin' | 'member' } }>(`/api/admin/workspaces/${workspaceId}/members`, {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    // User search (for adding existing users to workspace)
    searchUsers: (query: string, workspaceId?: string) =>
      request<{ users: Array<{ id: string; email: string; name: string }> }>(
        `/api/admin/users/search?q=${encodeURIComponent(query)}${workspaceId ? `&workspaceId=${workspaceId}` : ''}`
      ),

    // Super-admin user management
    listUsers: () =>
      request<{ users: Array<UserInfo & { workspaces: Array<{ id: string; name: string; role: 'admin' | 'member' }> }> }>('/api/admin/users'),

    toggleSuperAdmin: (userId: string, isSuperAdmin: boolean) =>
      request<UserInfo>(`/api/admin/users/${userId}/super-admin`, {
        method: 'PATCH',
        body: JSON.stringify({ isSuperAdmin }),
      }),

    // Audit logs (super-admin)
    getAuditLogs: (params?: { workspaceId?: string; userId?: string; action?: string; limit?: number; offset?: number }) =>
      request<{ logs: AuditLog[] }>(`/api/admin/audit-logs${params ? `?${new URLSearchParams(params as Record<string, string>)}` : ''}`),

    exportAuditLogs: (params?: { workspaceId?: string; userId?: string; action?: string; from?: string; to?: string }) =>
      `${API_URL}/api/admin/audit-logs/export${params ? `?${new URLSearchParams(params as Record<string, string>)}` : ''}`,

    // Impersonation
    startImpersonation: (userId: string) =>
      request<{ originalUserId: string; impersonating: { userId: string; userName: string } }>(`/api/admin/impersonate/${userId}`, {
        method: 'POST',
      }),

    endImpersonation: () =>
      request('/api/admin/impersonate', {
        method: 'DELETE',
      }),
  },

  invites: {
    // Public invite operations
    validate: (token: string) =>
      request<{ email: string; workspaceName: string; invitedBy: string; role: 'admin' | 'member'; userExists: boolean; alreadyMember?: boolean }>(`/api/invites/${token}`),

    accept: (token: string, data?: { password?: string; name?: string }) =>
      request<LoginResponse>(`/api/invites/${token}/accept`, {
        method: 'POST',
        body: JSON.stringify(data || {}),
      }),
  },

  apiTokens: {
    list: () =>
      request<ApiToken[]>('/api/api-tokens'),

    create: (data: { name: string; expires_in_days?: number }) =>
      request<ApiTokenCreateResponse>('/api/api-tokens', {
        method: 'POST',
        body: JSON.stringify(data),
      }),

    revoke: (tokenId: string) =>
      request('/api/api-tokens/' + tokenId, {
        method: 'DELETE',
      }),
  },

  developer: {
    oauthApps: {
      list: () =>
        request<{ apps: DeveloperOAuthApp[] }>('/api/developer/oauth-apps'),

      listScopes: () =>
        request<{ scopes: DeveloperOAuthScope[] }>('/api/developer/oauth-apps/scopes'),

      create: (data: { name: string; client_type?: 'confidential' | 'public'; redirect_uris: string[]; requested_scopes: string[] }) =>
        request<{ app: DeveloperOAuthAppWithSecret }>('/api/developer/oauth-apps', {
          method: 'POST',
          body: JSON.stringify(data),
        }),

      rotateSecret: (appId: string) =>
        request<{ app: DeveloperOAuthAppWithSecret }>(`/api/developer/oauth-apps/${appId}/rotate-secret`, {
          method: 'POST',
        }),

      createDogfoodToken: (appId: string) =>
        request<DeveloperDogfoodToken>(`/api/developer/oauth-apps/${appId}/dogfood-token`, {
          method: 'POST',
        }),

      listAuditLogs: (filters: DeveloperPublicApiAuditLogFilters = {}) => {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(filters)) {
          if (value === undefined || value === '') continue;
          params.set(key, String(value));
        }
        const query = params.toString();
        return request<{ logs: DeveloperPublicApiAuditLog[]; next_cursor: string | null }>(
          `/api/developer/oauth-apps/audit-logs${query ? `?${query}` : ''}`
        );
      },
    },

    webhooks: {
      list: () =>
        request<{ subscriptions: DeveloperWebhookSubscription[] }>('/api/developer/webhooks'),

      listEventTypes: () =>
        request<{ event_types: DeveloperWebhookEventType[] }>('/api/developer/webhooks/event-types'),

      create: (data: { oauth_app_id: string; target_url: string; event_types: string[] }) =>
        request<{ subscription: DeveloperWebhookSubscriptionWithSecret }>('/api/developer/webhooks', {
          method: 'POST',
          body: JSON.stringify(data),
        }),

      rotateSecret: (subscriptionId: string) =>
        request<{ subscription: DeveloperWebhookSubscriptionWithSecret }>(
          `/api/developer/webhooks/${subscriptionId}/rotate-secret`,
          { method: 'POST' }
        ),

      update: (subscriptionId: string, data: DeveloperWebhookSubscriptionUpdate) =>
        request<{ subscription: DeveloperWebhookSubscription }>(`/api/developer/webhooks/${subscriptionId}`, {
          method: 'PATCH',
          body: JSON.stringify(data),
        }),

      delete: (subscriptionId: string) =>
        request<void>(`/api/developer/webhooks/${subscriptionId}`, {
          method: 'DELETE',
        }),

      listDeliveries: (options: { limit?: number; statuses?: DeveloperWebhookDeliveryStatus[] } = {}) => {
        const params = new URLSearchParams({ limit: String(options.limit ?? 50) });
        for (const status of options.statuses ?? []) {
          params.append('status', status);
        }
        return request<{ deliveries: DeveloperWebhookDelivery[] }>(
          `/api/developer/webhooks/deliveries?${params.toString()}`
        );
      },

      replayDelivery: (deliveryId: string) =>
        request<{ delivery: DeveloperWebhookDelivery }>(`/api/developer/webhooks/deliveries/${deliveryId}/replay`, {
          method: 'POST',
        }),
    },
  },

  public: {
    webhooks: {
      list: (token: string, options: { limit?: number; cursor?: string } = {}) => {
        const params = new URLSearchParams();
        if (options.limit !== undefined) params.set('limit', String(options.limit));
        if (options.cursor !== undefined) params.set('cursor', options.cursor);
        const query = params.toString();
        return publicApiRequest<{ data: DeveloperWebhookSubscription[]; next_cursor: string | null }>(
          `/webhooks${query ? `?${query}` : ''}`,
          token
        );
      },

      create: (token: string, data: { target_url: string; event_types: string[] }) =>
        publicApiRequest<DeveloperWebhookSubscriptionWithSecret>('/webhooks', token, {
          method: 'POST',
          body: JSON.stringify(data),
        }),

      rotateSecret: (token: string, subscriptionId: string) =>
        publicApiRequest<DeveloperWebhookSubscriptionWithSecret>(
          `/webhooks/${encodeURIComponent(subscriptionId)}/rotate`,
          token,
          { method: 'POST' }
        ),

      update: (token: string, subscriptionId: string, data: DeveloperWebhookSubscriptionUpdate) =>
        publicApiRequest<DeveloperWebhookSubscription>(`/webhooks/${encodeURIComponent(subscriptionId)}`, token, {
          method: 'PATCH',
          body: JSON.stringify(data),
        }),

      delete: (token: string, subscriptionId: string) =>
        publicApiRequest<void>(`/webhooks/${encodeURIComponent(subscriptionId)}`, token, {
          method: 'DELETE',
        }),

      listDeliveries: (token: string, options: {
        limit?: number;
        cursor?: string;
        statuses?: DeveloperWebhookDeliveryStatus[];
        event_types?: string[];
        created_after?: string;
        created_before?: string;
      } = {}) => {
        const params = new URLSearchParams();
        if (options.limit !== undefined) params.set('limit', String(options.limit));
        if (options.cursor !== undefined) params.set('cursor', options.cursor);
        for (const status of options.statuses ?? []) params.append('status', status);
        for (const eventType of options.event_types ?? []) params.append('event_type', eventType);
        if (options.created_after !== undefined) params.set('created_after', options.created_after);
        if (options.created_before !== undefined) params.set('created_before', options.created_before);
        const query = params.toString();
        return publicApiRequest<{ data: DeveloperWebhookDelivery[]; next_cursor: string | null }>(
          `/webhooks/deliveries${query ? `?${query}` : ''}`,
          token
        );
      },

      replayDelivery: (token: string, deliveryId: string) =>
        publicApiRequest<DeveloperWebhookDelivery>(
          `/webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`,
          token,
          { method: 'POST' }
        ),
    },
  },
};
