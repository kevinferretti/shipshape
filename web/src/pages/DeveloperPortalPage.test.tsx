import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  showToast: vi.fn(),
  oauthAppsList: vi.fn(),
  oauthAppsCreate: vi.fn(),
  oauthAppsRotateSecret: vi.fn(),
  webhooksList: vi.fn(),
  webhooksCreate: vi.fn(),
  webhooksRotateSecret: vi.fn(),
  webhooksListDeliveries: vi.fn(),
  webhooksReplayDelivery: vi.fn(),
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
        create: mocks.oauthAppsCreate,
        rotateSecret: mocks.oauthAppsRotateSecret,
      },
      webhooks: {
        list: mocks.webhooksList,
        create: mocks.webhooksCreate,
        rotateSecret: mocks.webhooksRotateSecret,
        listDeliveries: mocks.webhooksListDeliveries,
        replayDelivery: mocks.webhooksReplayDelivery,
      },
    },
  },
}));

import { DeveloperPortalPage } from './DeveloperPortalPage';

describe('DeveloperPortalPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.oauthAppsList.mockResolvedValue({
      success: true,
      data: {
        apps: [{
          id: 'app-1',
          name: 'Webhook App',
          client_id: 'ship_oac_existing',
          redirect_uris: ['https://client.example.com/callback'],
          requested_scopes: ['documents:read', 'webhooks:manage'],
          revoked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }],
      },
    });
    mocks.webhooksList.mockResolvedValue({
      success: true,
      data: { subscriptions: [] },
    });
    mocks.webhooksListDeliveries.mockResolvedValue({
      success: true,
      data: {
        deliveries: [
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
          },
        ],
      },
    });
  });

  it('creates apps and displays the raw client secret once', async () => {
    mocks.oauthAppsCreate.mockResolvedValue({
      success: true,
      data: {
        app: {
          id: 'app-2',
          name: 'New App',
          client_id: 'ship_oac_new',
          client_secret: 'ship_oas_once',
          redirect_uris: ['https://new.example.com/callback'],
          requested_scopes: ['documents:read', 'webhooks:manage'],
          revoked_at: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          warning: 'Save this client secret now. It will not be shown again.',
        },
      },
    });

    render(<DeveloperPortalPage />);

    await screen.findByText('Webhook App');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New App' } });
    fireEvent.change(screen.getByLabelText('Redirect URIs'), {
      target: { value: 'https://new.example.com/callback' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create App' }));

    await screen.findByText('ship_oas_once');
    expect(mocks.oauthAppsCreate).toHaveBeenCalledWith({
      name: 'New App',
      redirect_uris: ['https://new.example.com/callback'],
      requested_scopes: ['documents:read', 'webhooks:manage'],
    });
    expect(screen.getByText('New App')).toBeInTheDocument();
  });

  it('creates webhook subscriptions and displays the raw signing secret once', async () => {
    mocks.webhooksCreate.mockResolvedValue({
      success: true,
      data: {
        subscription: {
          id: 'subscription-1',
          target_url: 'https://hooks.example.com/ship',
          event_types: ['document.created'],
          active: true,
          signing_secret: 'whsec_once',
          signing_secret_fingerprint: 'fp_123',
          signing_secret_version: 1,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          warning: 'Save this signing secret now. It will not be shown again.',
        },
      },
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Webhooks' }));
    expect(screen.getByLabelText('document.updated')).toBeInTheDocument();
    expect(screen.getByLabelText('issue.assigned')).toBeInTheDocument();
    expect(screen.getByLabelText('sprint.completed')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Target URL'), {
      target: { value: 'https://hooks.example.com/ship' },
    });
    fireEvent.click(screen.getByLabelText('issue.assigned'));
    fireEvent.click(screen.getByRole('button', { name: 'Create Webhook' }));

    await screen.findByText('whsec_once');
    expect(mocks.webhooksCreate).toHaveBeenCalledWith({
      oauth_app_id: 'app-1',
      target_url: 'https://hooks.example.com/ship',
      event_types: ['document.created', 'issue.assigned'],
    });
    expect(screen.getByText(/fp_123/)).toBeInTheDocument();
  });

  it('replays failed deliveries', async () => {
    mocks.webhooksReplayDelivery.mockResolvedValue({
      success: true,
      data: {
        delivery: {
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
        },
      },
    });

    render(<DeveloperPortalPage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Delivery Log' }));
    expect(mocks.webhooksListDeliveries).toHaveBeenCalledWith({
      limit: 50,
    });
    expect(await screen.findByText('success')).toBeInTheDocument();
    expect(screen.getByText('202')).toBeInTheDocument();
    const replayButtons = screen.getAllByRole('button', { name: 'Replay' });
    expect(replayButtons[1]).toBeDisabled();
    fireEvent.click(replayButtons[0]);

    await waitFor(() => expect(mocks.webhooksReplayDelivery).toHaveBeenCalledWith('delivery-1'));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Replay' })).toHaveLength(2);
      expect(screen.getAllByRole('button', { name: 'Replay' })[0]).toBeDisabled();
    });
  });
});
