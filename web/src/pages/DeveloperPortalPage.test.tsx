import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PUBLIC_SCOPE_DEFINITIONS, SUPPORTED_WEBHOOK_EVENT_TYPES } from '@ship/shared';

const mocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  oauthAppsListScopes: vi.fn(),
  oauthAppsList: vi.fn(),
  oauthAppsCreate: vi.fn(),
  oauthAppsRotateSecret: vi.fn(),
  oauthAppsCreateDogfoodToken: vi.fn(),
  oauthAppsListAuditLogs: vi.fn(),
  publicWebhooksList: vi.fn(),
  publicWebhooksCreate: vi.fn(),
  publicWebhooksRotateSecret: vi.fn(),
  publicWebhooksUpdate: vi.fn(),
  publicWebhooksDelete: vi.fn(),
  publicWebhooksListDeliveries: vi.fn(),
  publicWebhooksReplayDelivery: vi.fn(),
  developerWebhooksListEventTypes: vi.fn(),
}));

vi.mock('@/contexts/WorkspaceContext', () => ({
  useWorkspace: () => ({
    currentWorkspace: { id: 'workspace-1', name: 'Test Workspace' },
    isWorkspaceAdmin: true,
  }),
}));

vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ showToast: mocks.showToast }),
}));

vi.mock('@/lib/api', () => ({
  api: {
    developer: {
      oauthApps: {
        list: mocks.oauthAppsList,
        listScopes: mocks.oauthAppsListScopes,
        create: mocks.oauthAppsCreate,
        rotateSecret: mocks.oauthAppsRotateSecret,
        createDogfoodToken: mocks.oauthAppsCreateDogfoodToken,
        listAuditLogs: mocks.oauthAppsListAuditLogs,
      },
      webhooks: {
        listEventTypes: mocks.developerWebhooksListEventTypes,
      },
    },
    public: {
      webhooks: {
        list: mocks.publicWebhooksList,
        create: mocks.publicWebhooksCreate,
        rotateSecret: mocks.publicWebhooksRotateSecret,
        update: mocks.publicWebhooksUpdate,
        delete: mocks.publicWebhooksDelete,
        listDeliveries: mocks.publicWebhooksListDeliveries,
        replayDelivery: mocks.publicWebhooksReplayDelivery,
      },
    },
  },
}));

import { DeveloperPortalPage } from './DeveloperPortalPage';

describe('DeveloperPortalPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: undefined,
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mocks.oauthAppsListScopes.mockResolvedValue({
      success: true,
      data: {
        scopes: PUBLIC_SCOPE_DEFINITIONS.map((definition) => ({ ...definition })),
      },
    });
    mocks.developerWebhooksListEventTypes.mockResolvedValue({
      success: true,
      data: {
        event_types: SUPPORTED_WEBHOOK_EVENT_TYPES.map((type) => ({
          type,
          schema_version: 1,
        })),
      },
    });
    mocks.oauthAppsList.mockResolvedValue({
      success: true,
      data: {
        apps: [{
          id: 'app-1',
          name: 'Webhook App',
          client_id: 'ship_oac_existing',
          client_type: 'confidential',
          redirect_uris: ['https://client.example.com/callback'],
          requested_scopes: ['documents:read', 'webhooks:manage'],
          revoked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }],
      },
    });
    mocks.oauthAppsCreateDogfoodToken.mockResolvedValue({
      success: true,
      data: {
        access_token: 'pf_at_portal_webhooks',
        token_type: 'Bearer',
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        scopes: ['webhooks:manage'],
      },
    });
    mocks.publicWebhooksList.mockResolvedValue({
      success: true,
      data: { data: [], next_cursor: null },
    });
    mocks.publicWebhooksUpdate.mockResolvedValue({
      success: true,
      data: {
        id: 'subscription-1',
        target_url: 'https://hooks.example.com/updated',
        event_types: ['issue.assigned'],
        active: false,
        signing_secret_fingerprint: 'fp_123',
        signing_secret_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    mocks.publicWebhooksDelete.mockResolvedValue({
      success: true,
      data: {},
    });
    mocks.publicWebhooksListDeliveries.mockResolvedValue({
      success: true,
      data: {
        data: [
          {
            id: 'delivery-1',
            webhook_subscription_id: 'subscription-1',
            webhook_event_id: 'event-1',
            event_type: 'document.created',
            signing_secret_version: 1,
            attempt_number: 1,
            status: 'dlq',
            request_url: 'https://hooks.example.com/ship',
            response_status: 400,
            response_excerpt: 'bad request',
            error_message: null,
            latency_ms: 12,
            attempted_at: new Date().toISOString(),
            next_attempt_at: null,
            completed_at: new Date().toISOString(),
            attempts: [],
          },
          {
            id: 'delivery-2',
            webhook_subscription_id: 'subscription-1',
            webhook_event_id: 'event-2',
            event_type: 'document.created',
            signing_secret_version: 1,
            attempt_number: 1,
            status: 'success',
            request_url: 'https://hooks.example.com/ship',
            response_status: 202,
            response_excerpt: 'accepted',
            error_message: null,
            latency_ms: 10,
            attempted_at: new Date().toISOString(),
            next_attempt_at: null,
            completed_at: new Date().toISOString(),
            attempts: [],
          },
        ],
        next_cursor: null,
      },
    });
    mocks.oauthAppsListAuditLogs.mockResolvedValue({
      success: true,
      data: {
        logs: [
          {
            id: 'audit-1',
            workspace_id: 'workspace-1',
            oauth_app_id: 'app-1',
            app_name: 'Webhook App',
            client_id: 'ship_oac_existing',
            user_id: 'user-1',
            user_email: 'developer@example.com',
            method: 'GET',
            route: 'GET /api/v1/documents',
            scope: 'documents:read',
            status: 200,
            latency_ms: 12.5,
            request_id: 'req-audit-1',
            created_at: new Date().toISOString(),
          },
        ],
        next_cursor: 'cursor-1',
      },
    });
  });

  function mockCreateAppWithSecret(secret = 'ship_oas_once') {
    mocks.oauthAppsCreate.mockResolvedValue({
      success: true,
      data: {
        app: {
          id: 'app-2',
          name: 'New App',
          client_id: 'ship_oac_new',
          client_type: 'confidential',
          client_secret: secret,
          redirect_uris: ['https://new.example.com/callback'],
          requested_scopes: ['documents:read', 'webhooks:manage'],
          revoked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          warning: 'Save this client secret now. It will not be shown again.',
        },
      },
    });
  }

  async function createAppAndRevealSecret() {
    render(<DeveloperPortalPage />);

    await screen.findByText('Webhook App');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New App' } });
    fireEvent.change(screen.getByLabelText('Redirect URIs'), {
      target: { value: 'https://new.example.com/callback' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    await screen.findByText('ship_oas_once');
  }

  it('creates apps and displays the raw client secret once', async () => {
    mockCreateAppWithSecret();
    await createAppAndRevealSecret();

    expect(mocks.oauthAppsCreate).toHaveBeenCalledWith({
      name: 'New App',
      client_type: 'confidential',
      redirect_uris: ['https://new.example.com/callback'],
      requested_scopes: ['documents:read', 'webhooks:manage'],
    });
    expect(screen.getByText('New App')).toBeInTheDocument();
  });

  it('loads registry-backed scopes and renders every public scope option', async () => {
    render(<DeveloperPortalPage />);

    await screen.findByText('Webhook App');

    expect(mocks.oauthAppsListScopes).toHaveBeenCalled();
    for (const scope of PUBLIC_SCOPE_DEFINITIONS) {
      expect(screen.getByLabelText(scope.name)).toBeInTheDocument();
    }
  });

  it('submits issue and sprint scopes selected from registry metadata', async () => {
    mockCreateAppWithSecret();

    render(<DeveloperPortalPage />);

    await screen.findByText('Webhook App');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Full Scope App' } });
    fireEvent.change(screen.getByLabelText('Redirect URIs'), {
      target: { value: 'https://full.example.com/callback' },
    });
    fireEvent.click(screen.getByLabelText('issues:read'));
    fireEvent.click(screen.getByLabelText('sprints:write'));
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    await waitFor(() => expect(mocks.oauthAppsCreate).toHaveBeenCalledWith({
      name: 'Full Scope App',
      client_type: 'confidential',
      redirect_uris: ['https://full.example.com/callback'],
      requested_scopes: ['documents:read', 'webhooks:manage', 'issues:read', 'sprints:write'],
    }));
  });

  it('copies the revealed client secret with the Clipboard API', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    mockCreateAppWithSecret();

    await createAppAndRevealSecret();
    mocks.showToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ship_oas_once'));
    await waitFor(() => expect(mocks.showToast).toHaveBeenLastCalledWith('Secret copied'));
  });

  it('falls back to a hidden textarea when Clipboard API copy is denied', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('clipboard denied'));
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });
    mockCreateAppWithSecret();

    await createAppAndRevealSecret();
    mocks.showToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ship_oas_once'));
    expect(execCommand).toHaveBeenCalledWith('copy');
    await waitFor(() => expect(mocks.showToast).toHaveBeenLastCalledWith('Secret copied'));
  });

  it('shows an error when the secret cannot be copied', async () => {
    const execCommand = vi.fn().mockReturnValue(false);
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      value: execCommand,
    });
    mockCreateAppWithSecret();

    await createAppAndRevealSecret();
    mocks.showToast.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));

    await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
    await waitFor(() => expect(mocks.showToast).toHaveBeenLastCalledWith('Unable to copy secret', 'error'));
  });

  it('creates public OAuth apps without displaying a client secret', async () => {
    mocks.oauthAppsCreate.mockResolvedValue({
      success: true,
      data: {
        app: {
          id: 'app-3',
          name: 'Browser PKCE App',
          client_id: 'ship_oac_public',
          client_type: 'public',
          redirect_uris: ['https://ship-mvp.demos.kevinferretti.com/'],
          requested_scopes: ['documents:read', 'documents:write'],
          revoked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      },
    });

    render(<DeveloperPortalPage />);

    await screen.findByText('Webhook App');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Browser PKCE App' } });
    fireEvent.change(screen.getByLabelText('Client Type'), { target: { value: 'public' } });
    fireEvent.change(screen.getByLabelText('Redirect URIs'), {
      target: { value: 'https://ship-mvp.demos.kevinferretti.com/' },
    });
    fireEvent.click(screen.getByLabelText('documents:write'));
    fireEvent.click(screen.getByLabelText('webhooks:manage'));
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    await waitFor(() => expect(mocks.oauthAppsCreate).toHaveBeenCalledWith({
      name: 'Browser PKCE App',
      client_type: 'public',
      redirect_uris: ['https://ship-mvp.demos.kevinferretti.com/'],
      requested_scopes: ['documents:read', 'documents:write'],
    }));
    expect(screen.getByText('Browser PKCE App')).toBeInTheDocument();
    expect(screen.queryByText(/client secret/i)).not.toBeInTheDocument();
  });

  it('loads webhook subscription pages and the first delivery page per app', async () => {
    mocks.oauthAppsList.mockResolvedValue({
      success: true,
      data: {
        apps: [
          {
            id: 'app-1',
            name: 'Webhook App',
            client_id: 'ship_oac_existing',
            client_type: 'confidential',
            redirect_uris: ['https://client.example.com/callback'],
            requested_scopes: ['documents:read', 'webhooks:manage'],
            revoked_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          {
            id: 'app-2',
            name: 'Second Webhook App',
            client_id: 'ship_oac_second',
            client_type: 'confidential',
            redirect_uris: ['https://second.example.com/callback'],
            requested_scopes: ['webhooks:manage'],
            revoked_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      },
    });
    mocks.oauthAppsCreateDogfoodToken.mockImplementation(async (appId: string) => ({
      success: true,
      data: {
        access_token: `token-${appId}`,
        token_type: 'Bearer',
        expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        scopes: ['webhooks:manage'],
      },
    }));
    mocks.publicWebhooksList.mockImplementation(async (token: string, options: { cursor?: string }) => {
      if (token === 'token-app-1' && !options.cursor) {
        return {
          success: true,
          data: {
            data: [{
              id: 'subscription-1',
              target_url: 'https://hooks.example.com/app-one-page-one',
              event_types: ['document.created'],
              active: true,
              signing_secret_fingerprint: 'fp_1',
              signing_secret_version: 1,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
            next_cursor: 'subscriptions-cursor-app-1',
          },
        };
      }

      if (token === 'token-app-1' && options.cursor === 'subscriptions-cursor-app-1') {
        return {
          success: true,
          data: {
            data: [{
              id: 'subscription-2',
              target_url: 'https://hooks.example.com/app-one-page-two',
              event_types: ['issue.assigned'],
              active: true,
              signing_secret_fingerprint: 'fp_2',
              signing_secret_version: 1,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }],
            next_cursor: null,
          },
        };
      }

      return {
        success: true,
        data: {
          data: [{
            id: 'subscription-3',
            target_url: 'https://hooks.example.com/app-two',
            event_types: ['document.updated'],
            active: true,
            signing_secret_fingerprint: 'fp_3',
            signing_secret_version: 1,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }],
          next_cursor: null,
        },
      };
    });
    mocks.publicWebhooksListDeliveries.mockImplementation(async (token: string, options: { cursor?: string }) => {
      const delivery = (id: string, requestUrl: string, attemptedAt: string) => ({
        id,
        webhook_subscription_id: 'subscription-1',
        webhook_event_id: `event-${id}`,
        platform_event_id: '00000000-0000-4000-8000-000000000001',
        idempotency_key: `idem-${id}`,
        event_type: 'document.created',
        signing_secret_version: 1,
        attempt_number: 1,
        status: 'success',
        request_url: requestUrl,
        response_status: 202,
        response_excerpt: 'accepted',
        error_message: null,
        latency_ms: 10,
        attempted_at: attemptedAt,
        next_attempt_at: null,
        completed_at: attemptedAt,
        attempts: [],
      });

      if (token === 'token-app-1' && !options.cursor) {
        return {
          success: true,
          data: {
            data: [delivery('delivery-oldest', 'https://hooks.example.com/delivery-oldest', '2026-01-01T00:00:00.000Z')],
            next_cursor: 'deliveries-cursor-app-1',
          },
        };
      }

      if (token === 'token-app-1' && options.cursor === 'deliveries-cursor-app-1') {
        return {
          success: true,
          data: {
            data: [delivery('delivery-newest', 'https://hooks.example.com/delivery-newest', '2026-01-03T00:00:00.000Z')],
            next_cursor: null,
          },
        };
      }

      if (token === 'token-app-2' && !options.cursor) {
        return {
          success: true,
          data: {
            data: [delivery('delivery-middle', 'https://hooks.example.com/delivery-middle', '2026-01-02T00:00:00.000Z')],
            next_cursor: 'deliveries-cursor-app-2-page-2',
          },
        };
      }

      if (token === 'token-app-2' && options.cursor === 'deliveries-cursor-app-2-page-2') {
        return {
          success: true,
          data: {
            data: [delivery('delivery-later', 'https://hooks.example.com/delivery-later', '2026-01-04T00:00:00.000Z')],
            next_cursor: 'deliveries-cursor-app-2-page-3',
          },
        };
      }

      if (token === 'token-app-2' && options.cursor === 'deliveries-cursor-app-2-page-3') {
        return {
          success: true,
          data: {
            data: [delivery('delivery-latest', 'https://hooks.example.com/delivery-latest', '2026-01-05T00:00:00.000Z')],
            next_cursor: null,
          },
        };
      }

      return {
        success: true,
        data: {
          data: [],
          next_cursor: null,
        },
      };
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Webhooks' }));
    expect(await screen.findByText('https://hooks.example.com/app-one-page-one')).toBeInTheDocument();
    expect(screen.getByText('https://hooks.example.com/app-one-page-two')).toBeInTheDocument();
    expect(screen.getByText('https://hooks.example.com/app-two')).toBeInTheDocument();
    expect(mocks.publicWebhooksList).toHaveBeenCalledWith('token-app-1', {
      limit: 100,
      cursor: 'subscriptions-cursor-app-1',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Delivery Log' }));
    const middle = await screen.findByText('https://hooks.example.com/delivery-middle');
    const oldest = screen.getByText('https://hooks.example.com/delivery-oldest');
    expect(middle.compareDocumentPosition(oldest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('https://hooks.example.com/delivery-newest')).not.toBeInTheDocument();
    expect(screen.getAllByText(/idempotency idem-delivery-/)).toHaveLength(2);
    expect(mocks.publicWebhooksListDeliveries).toHaveBeenCalledWith('token-app-1', {
      limit: 50,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const later = await screen.findByText('https://hooks.example.com/delivery-later');
    const newest = await screen.findByText('https://hooks.example.com/delivery-newest');
    const loadedMiddle = screen.getByText('https://hooks.example.com/delivery-middle');
    const loadedOldest = screen.getByText('https://hooks.example.com/delivery-oldest');
    expect(later.compareDocumentPosition(newest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(newest.compareDocumentPosition(loadedMiddle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(loadedMiddle.compareDocumentPosition(loadedOldest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mocks.publicWebhooksListDeliveries).toHaveBeenCalledWith('token-app-1', {
      limit: 50,
      cursor: 'deliveries-cursor-app-1',
    });

    const callsBeforeExhaustedLoadMore = mocks.publicWebhooksListDeliveries.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    const latest = await screen.findByText('https://hooks.example.com/delivery-latest');
    expect(latest.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mocks.publicWebhooksListDeliveries).toHaveBeenCalledWith('token-app-2', {
      limit: 50,
      cursor: 'deliveries-cursor-app-2-page-3',
    });
    expect(mocks.publicWebhooksListDeliveries.mock.calls.slice(callsBeforeExhaustedLoadMore)).not.toContainEqual([
      'token-app-1',
      { limit: 50 },
    ]);
  });

  it('applies delivery filters to public webhook delivery pages', async () => {
    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delivery Log' }));
    await screen.findAllByText('https://hooks.example.com/ship');

    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-1' } });
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'issue.assigned' } });
    fireEvent.click(screen.getByLabelText('dlq'));
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-01-01T00:00' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-01-31T23:59' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(mocks.publicWebhooksListDeliveries).toHaveBeenLastCalledWith('pf_at_portal_webhooks', {
      limit: 50,
      statuses: ['dlq'],
      event_types: ['issue.assigned'],
      created_after: '2026-01-01T00:00:00.000Z',
      created_before: '2026-01-31T23:59:00.000Z',
    }));
  });

  it('creates webhook subscriptions and displays the raw signing secret once', async () => {
    mocks.publicWebhooksCreate.mockResolvedValue({
      success: true,
      data: {
        id: 'subscription-1',
        target_url: 'https://hooks.example.com/ship',
        event_types: ['document.created'],
        active: true,
        signing_secret: 'whsec_once',
        signing_secret_fingerprint: 'fp_123',
        signing_secret_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Webhooks' }));
    for (const eventType of SUPPORTED_WEBHOOK_EVENT_TYPES) {
      expect(screen.getByLabelText(eventType)).toBeInTheDocument();
    }
    fireEvent.change(screen.getByLabelText('Target URL'), {
      target: { value: 'https://hooks.example.com/ship' },
    });
    fireEvent.click(screen.getByLabelText('issue.assigned'));
    fireEvent.click(screen.getByRole('button', { name: 'Create Webhook' }));

    await screen.findByText('whsec_once');
    expect(mocks.oauthAppsCreateDogfoodToken).toHaveBeenCalledWith('app-1');
    expect(mocks.publicWebhooksCreate).toHaveBeenCalledWith('pf_at_portal_webhooks', {
      target_url: 'https://hooks.example.com/ship',
      event_types: ['document.created', 'issue.assigned'],
    });
    expect(screen.getByText(/fp_123/)).toBeInTheDocument();
  });

  it('updates active state, edits details, and deletes webhook subscriptions', async () => {
    mocks.publicWebhooksList.mockResolvedValue({
      success: true,
      data: {
        data: [{
          id: 'subscription-1',
          target_url: 'https://hooks.example.com/ship',
          event_types: ['document.created'],
          active: true,
          signing_secret_fingerprint: 'fp_123',
          signing_secret_version: 1,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }],
        next_cursor: null,
      },
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Webhooks' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Deactivate' }));
    await waitFor(() => expect(mocks.publicWebhooksUpdate).toHaveBeenCalledWith('pf_at_portal_webhooks', 'subscription-1', {
      active: false,
    }));
    await screen.findByText('inactive');

    mocks.publicWebhooksUpdate.mockResolvedValueOnce({
      success: true,
      data: {
        id: 'subscription-1',
        target_url: 'https://hooks.example.com/updated',
        event_types: ['issue.assigned'],
        active: true,
        signing_secret_fingerprint: 'fp_123',
        signing_secret_version: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reactivate' }));
    await waitFor(() => expect(mocks.publicWebhooksUpdate).toHaveBeenLastCalledWith('pf_at_portal_webhooks', 'subscription-1', {
      active: true,
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Webhook target URL'), {
      target: { value: 'https://hooks.example.com/updated' },
    });
    fireEvent.click(screen.getAllByLabelText('document.created').at(-1)!);
    fireEvent.click(screen.getAllByLabelText('issue.assigned').at(-1)!);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mocks.publicWebhooksUpdate).toHaveBeenLastCalledWith('pf_at_portal_webhooks', 'subscription-1', {
      target_url: 'https://hooks.example.com/updated',
      event_types: ['document.created'],
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mocks.publicWebhooksDelete).toHaveBeenCalledWith('pf_at_portal_webhooks', 'subscription-1'));
    await screen.findByText('No webhook subscriptions');
  });

  it('replays failed deliveries', async () => {
    mocks.publicWebhooksReplayDelivery.mockResolvedValue({
      success: true,
      data: {
        id: 'delivery-1',
        webhook_subscription_id: 'subscription-1',
        webhook_event_id: 'event-1',
        event_type: 'document.created',
        signing_secret_version: 1,
        attempt_number: 2,
        status: 'success',
        request_url: 'https://hooks.example.com/ship',
        response_status: 202,
        response_excerpt: 'replayed',
        error_message: null,
        latency_ms: 14,
        attempted_at: new Date().toISOString(),
        next_attempt_at: null,
        completed_at: new Date().toISOString(),
        attempts: [],
      },
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delivery Log' }));
    expect(mocks.publicWebhooksListDeliveries).toHaveBeenCalledWith('pf_at_portal_webhooks', {
      limit: 50,
    });
    await waitFor(() => expect(screen.getAllByText('success').length).toBeGreaterThan(0));
    expect(screen.getByText('202')).toBeInTheDocument();
    const replayButtons = screen.getAllByRole('button', { name: 'Replay' });
    expect(replayButtons[1]).toBeDisabled();
    fireEvent.click(replayButtons[0]);

    await waitFor(() => expect(mocks.publicWebhooksReplayDelivery).toHaveBeenCalledWith('pf_at_portal_webhooks', 'delivery-1'));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Replay' })).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: 'Replay' })[0]).toBeDisabled();
    });
  });

  it('shows public API audit logs and applies filters', async () => {
    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'API Audit' }));

    expect(await screen.findByText('Public API Calls')).toBeInTheDocument();
    expect(screen.getByText('GET /api/v1/documents')).toBeInTheDocument();
    expect(screen.getByText('documents:read')).toBeInTheDocument();
    expect(screen.getByText('req-audit-1')).toBeInTheDocument();
    expect(mocks.oauthAppsListAuditLogs).toHaveBeenCalledWith({ limit: 50 });

    fireEvent.change(screen.getByLabelText('App'), { target: { value: 'app-1' } });
    fireEvent.change(screen.getByLabelText('Route'), { target: { value: 'documents' } });
    fireEvent.change(screen.getByLabelText('Scope'), { target: { value: 'documents:read' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('Request ID'), { target: { value: 'req-audit-1' } });
    fireEvent.change(screen.getByLabelText('Min latency ms'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('Max latency ms'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await waitFor(() => expect(mocks.oauthAppsListAuditLogs).toHaveBeenLastCalledWith({
      app_id: 'app-1',
      route: 'documents',
      scope: 'documents:read',
      status: 200,
      request_id: 'req-audit-1',
      min_latency_ms: 10,
      max_latency_ms: 20,
      limit: 50,
    }));

    mocks.oauthAppsListAuditLogs.mockResolvedValueOnce({
      success: true,
      data: {
        logs: [
          {
            id: 'audit-2',
            workspace_id: 'workspace-1',
            oauth_app_id: 'app-1',
            app_name: 'Webhook App',
            client_id: 'ship_oac_existing',
            user_id: 'user-1',
            user_email: 'developer@example.com',
            method: 'POST',
            route: 'POST /api/v1/documents',
            scope: 'documents:write',
            status: 201,
            latency_ms: 20,
            request_id: 'req-audit-2',
            created_at: new Date().toISOString(),
          },
        ],
        next_cursor: null,
      },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(mocks.oauthAppsListAuditLogs).toHaveBeenLastCalledWith({
      app_id: 'app-1',
      route: 'documents',
      scope: 'documents:read',
      status: 200,
      request_id: 'req-audit-1',
      min_latency_ms: 10,
      max_latency_ms: 20,
      limit: 50,
      cursor: 'cursor-1',
    }));
  });

  it('clears audit filter errors after a successful retry', async () => {
    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'API Audit' }));
    await screen.findByText('req-audit-1');

    mocks.oauthAppsListAuditLogs.mockResolvedValueOnce({
      success: false,
      error: { message: 'Status must be an integer between 100 and 599' },
    });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '700' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    expect(await screen.findByText('Status must be an integer between 100 and 599')).toBeInTheDocument();

    mocks.oauthAppsListAuditLogs.mockResolvedValueOnce({
      success: true,
      data: {
        logs: [
          {
            id: 'audit-3',
            workspace_id: 'workspace-1',
            oauth_app_id: 'app-1',
            app_name: 'Webhook App',
            client_id: 'ship_oac_existing',
            user_id: 'user-1',
            user_email: 'developer@example.com',
            method: 'GET',
            route: 'GET /api/v1/documents/audit',
            scope: 'documents:read',
            status: 200,
            latency_ms: 8,
            request_id: 'req-audit-3',
            created_at: new Date().toISOString(),
          },
        ],
        next_cursor: null,
      },
    });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: '200' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

    await screen.findByText('req-audit-3');
    expect(screen.queryByText('Status must be an integer between 100 and 599')).not.toBeInTheDocument();
  });
});
