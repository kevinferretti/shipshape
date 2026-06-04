import { FormEvent, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  DeveloperOAuthApp,
  DeveloperOAuthScope,
  PublicApiRateLimitDiagnostics,
  DeveloperPublicApiAuditLog,
  DeveloperPublicApiAuditLogFilters,
  DeveloperWebhookDelivery,
  DeveloperWebhookEventType,
  DeveloperWebhookSubscription,
} from '@/lib/api';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import { useToast } from '@/components/ui/Toast';
import { cn } from '@/lib/cn';
import { PUBLIC_SCOPE_DEFINITIONS, SUPPORTED_WEBHOOK_EVENT_TYPES } from '@ship/shared';

type PortalTab = 'apps' | 'webhooks' | 'deliveries' | 'audit';
type PortalWebhookSubscription = DeveloperWebhookSubscription & { oauth_app_id: string };
type PortalWebhookDelivery = DeveloperWebhookDelivery & { oauth_app_id: string };
type RevealedSecret =
  | { kind: 'client'; label: string; value: string; warning: string }
  | { kind: 'webhook'; label: string; value: string; warning: string };

const DEFAULT_PUBLIC_SCOPES: DeveloperOAuthScope[] = PUBLIC_SCOPE_DEFINITIONS.map((definition) => ({ ...definition }));
const DEFAULT_WEBHOOK_EVENT_TYPES: DeveloperWebhookEventType[] = SUPPORTED_WEBHOOK_EVENT_TYPES.map((type) => ({
  type,
  schema_version: 1,
}));
const REPLAYABLE_DELIVERY_STATUSES: DeveloperWebhookDelivery['status'][] = ['failed', 'dlq'];
const PUBLIC_WEBHOOK_PAGE_LIMIT = 100;
const PUBLIC_WEBHOOK_DELIVERY_PAGE_LIMIT = 50;
const inputClassName = 'w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus:border-accent';
type OAuthClientType = DeveloperOAuthApp['client_type'];
type DogfoodTokenCacheEntry = {
  token: string;
  expiresAtMs: number;
};
type PublicWebhookListResult<T> = {
  success: boolean;
  data?: T[];
  nextCursor?: string | null;
  rateLimit?: PublicApiRateLimitDiagnostics;
  error?: { message: string };
};
type DeliveryFilters = {
  appId: string;
  eventType: string;
  statuses: DeveloperWebhookDelivery['status'][];
  createdAfter: string;
  createdBefore: string;
};
type DeliveryPageState = {
  filters: DeliveryFilters;
  nextCursorsByApp: Record<string, string | null>;
  rateLimitsByApp: Record<string, PublicApiRateLimitDiagnostics>;
  loading: boolean;
};

export function DeveloperPortalPage() {
  const { currentWorkspace, isWorkspaceAdmin } = useWorkspace();
  const { showToast } = useToast();
  const [activeTab, setActiveTab] = useState<PortalTab>('apps');
  const [apps, setApps] = useState<DeveloperOAuthApp[]>([]);
  const [availableScopes, setAvailableScopes] = useState<DeveloperOAuthScope[]>(DEFAULT_PUBLIC_SCOPES);
  const [availableWebhookEventTypes, setAvailableWebhookEventTypes] = useState<DeveloperWebhookEventType[]>(DEFAULT_WEBHOOK_EVENT_TYPES);
  const [subscriptions, setSubscriptions] = useState<PortalWebhookSubscription[]>([]);
  const [deliveries, setDeliveries] = useState<PortalWebhookDelivery[]>([]);
  const [deliveryPage, setDeliveryPage] = useState<DeliveryPageState>({
    filters: { appId: '', eventType: '', statuses: [], createdAfter: '', createdBefore: '' },
    nextCursorsByApp: {},
    rateLimitsByApp: {},
    loading: false,
  });
  const [auditLogs, setAuditLogs] = useState<DeveloperPublicApiAuditLog[]>([]);
  const [auditFilters, setAuditFilters] = useState<DeveloperPublicApiAuditLogFilters>({ limit: 50 });
  const [auditNextCursor, setAuditNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revealedSecret, setRevealedSecret] = useState<RevealedSecret | null>(null);
  const dogfoodTokens = useRef(new Map<string, DogfoodTokenCacheEntry>());

  const webhookCapableApps = useMemo(
    () => apps.filter((app) => app.requested_scopes.includes('webhooks:manage')),
    [apps]
  );

  useEffect(() => {
    if (!currentWorkspace || !isWorkspaceAdmin) return;
    loadPortalData();
  }, [currentWorkspace?.id, isWorkspaceAdmin]);

  async function loadPortalData() {
    setLoading(true);
    setError(null);

    // Boundary: OAuth app registration/secret rotation and workspace audit stay session-admin.
    // App-owned webhook operations below dogfood the external /api/v1 surface with app-scoped tokens.
    const [scopesRes, webhookEventTypesRes, appsRes] = await Promise.all([
      api.developer.oauthApps.listScopes(),
      api.developer.webhooks.listEventTypes(),
      api.developer.oauthApps.list(),
    ]);
    if (scopesRes.success && scopesRes.data) setAvailableScopes(scopesRes.data.scopes);
    if (webhookEventTypesRes.success && webhookEventTypesRes.data) {
      setAvailableWebhookEventTypes(webhookEventTypesRes.data.event_types);
    }
    if (appsRes.success && appsRes.data) setApps(appsRes.data.apps);

    let webhookError: string | null = null;
    if (appsRes.success && appsRes.data) {
      webhookError = await loadPublicWebhookData(
        appsRes.data.apps.filter((app) => app.requested_scopes.includes('webhooks:manage')),
        deliveryPage.filters,
        false
      );
    }
    const auditError = await loadAuditLogs({ limit: 50 }, false);

    setError(scopesRes.error?.message || webhookEventTypesRes.error?.message || appsRes.error?.message || webhookError || auditError || null);
    setLoading(false);
  }

  async function loadPublicWebhookData(
    appsForWebhooks: DeveloperOAuthApp[],
    filters: DeliveryFilters,
    appendDeliveries: boolean
  ): Promise<string | null> {
    if (appsForWebhooks.length === 0) {
      setSubscriptions([]);
      setDeliveries([]);
      setDeliveryPage((current) => ({
        ...current,
        filters,
        nextCursorsByApp: {},
        rateLimitsByApp: {},
      }));
      return null;
    }

    const deliveryApps = filters.appId
      ? appsForWebhooks.filter((app) => app.id === filters.appId)
      : appsForWebhooks;

    const results = await Promise.all(appsForWebhooks.map(async (app) => {
      try {
        const token = await getPublicWebhookToken(app.id);
        const webhooksRes = await listAllPublicWebhookSubscriptions(token);
        const hasStoredDeliveryCursor = Object.prototype.hasOwnProperty.call(deliveryPage.nextCursorsByApp, app.id);
        const deliveryCursor = appendDeliveries ? deliveryPage.nextCursorsByApp[app.id] : undefined;
        const shouldFetchDeliveries = deliveryApps.some((deliveryApp) => deliveryApp.id === app.id)
          && (!appendDeliveries || !hasStoredDeliveryCursor || deliveryCursor !== null);
        const deliveriesRes = shouldFetchDeliveries
          ? await listPublicWebhookDeliveriesPage(token, filters, deliveryCursor ?? undefined)
          : { success: true as const, data: [], nextCursor: null };
        return { appId: app.id, webhooksRes, deliveriesRes, error: null };
      } catch (error) {
        return {
          appId: app.id,
          webhooksRes: null,
          deliveriesRes: null,
          error: error instanceof Error ? error.message : 'Failed to load public webhook data',
        };
      }
    }));

    setSubscriptions(results.flatMap(({ appId, webhooksRes }) => (
      webhooksRes?.success && webhooksRes.data
        ? webhooksRes.data.map((subscription) => ({ ...subscription, oauth_app_id: appId }))
        : []
    )));
    const nextDeliveries = results.flatMap(({ appId, deliveriesRes }) => (
      deliveriesRes?.success && deliveriesRes.data
        ? deliveriesRes.data.map((delivery) => ({ ...delivery, oauth_app_id: appId }))
        : []
    ));
    setDeliveries((current) => (
      appendDeliveries
        ? mergeDeliveries(current, nextDeliveries).sort(compareDeliveriesNewestFirst)
        : nextDeliveries.sort(compareDeliveriesNewestFirst)
    ));
    setDeliveryPage((current) => ({
      ...current,
      filters,
      nextCursorsByApp: Object.fromEntries(results.map(({ appId, deliveriesRes }) => [
        appId,
        deliveriesRes?.success ? deliveriesRes.nextCursor ?? null : current.nextCursorsByApp[appId] ?? null,
      ])),
      rateLimitsByApp: {
        ...current.rateLimitsByApp,
        ...Object.fromEntries(results
          .filter(({ deliveriesRes }) => deliveriesRes?.success && deliveriesRes.rateLimit)
          .map(({ appId, deliveriesRes }) => [appId, deliveriesRes!.rateLimit!])),
      },
    }));

    const firstError = results
      .map(({ webhooksRes, deliveriesRes, error }) => error || webhooksRes?.error?.message || deliveriesRes?.error?.message)
      .find((message): message is string => Boolean(message));
    return firstError ?? null;
  }

  async function reloadDeliveryLog(filters: DeliveryFilters, append: boolean) {
    setDeliveryPage((current) => ({ ...current, loading: true }));
    const message = await loadPublicWebhookData(webhookCapableApps, filters, append);
    setError(message);
    setDeliveryPage((current) => ({ ...current, loading: false }));
  }

  async function handleApplyDeliveryFilters(filters: DeliveryFilters) {
    await reloadDeliveryLog(filters, false);
  }

  async function handleLoadMoreDeliveries() {
    await reloadDeliveryLog(deliveryPage.filters, true);
  }

  async function getPublicWebhookToken(appId: string): Promise<string> {
    const cached = dogfoodTokens.current.get(appId);
    if (cached && cached.expiresAtMs - Date.now() > 60_000) {
      return cached.token;
    }

    const response = await api.developer.oauthApps.createDogfoodToken(appId);
    if (!response.success || !response.data) {
      throw new Error(response.error?.message || 'Failed to issue public API dogfood token');
    }

    dogfoodTokens.current.set(appId, {
      token: response.data.access_token,
      expiresAtMs: new Date(response.data.expires_at).getTime(),
    });
    return response.data.access_token;
  }

  async function loadAuditLogs(filters: DeveloperPublicApiAuditLogFilters, append: boolean): Promise<string | null> {
    const response = await api.developer.oauthApps.listAuditLogs(filters);
    if (!response.success || !response.data) {
      const message = response.error?.message || 'Failed to load API audit logs';
      setError(message);
      return message;
    }

    setAuditLogs((current) => append ? [...current, ...response.data!.logs] : response.data!.logs);
    setAuditNextCursor(response.data.next_cursor);
    setError(null);
    return null;
  }

  async function handleApplyAuditFilters(filters: DeveloperPublicApiAuditLogFilters) {
    const nextFilters = { ...filters, limit: 50 };
    setAuditFilters(nextFilters);
    await loadAuditLogs(nextFilters, false);
  }

  async function handleLoadMoreAuditLogs() {
    if (!auditNextCursor) return;
    await loadAuditLogs({ ...auditFilters, cursor: auditNextCursor, limit: auditFilters.limit ?? 50 }, true);
  }

  async function handleCreateApp(data: { name: string; clientType: OAuthClientType; redirectUris: string[]; scopes: string[] }) {
    const response = await api.developer.oauthApps.create({
      name: data.name,
      client_type: data.clientType,
      redirect_uris: data.redirectUris,
      requested_scopes: data.scopes,
    });

    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to create app', 'error');
      return;
    }

    setApps((current) => [withoutSecret(response.data!.app), ...current]);
    if (response.data.app.client_secret) {
      setRevealedSecret({
        kind: 'client',
        label: `${response.data.app.name} client secret`,
        value: response.data.app.client_secret,
        warning: response.data.app.warning ?? 'Save this client secret now. It will not be shown again.',
      });
    } else {
      setRevealedSecret(null);
    }
    showToast('App created');
  }

  async function handleRotateAppSecret(app: DeveloperOAuthApp) {
    if (!confirm(`Rotate the client secret for ${app.name}? Existing integrations using the old secret must be updated.`)) {
      return;
    }

    const response = await api.developer.oauthApps.rotateSecret(app.id);
    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to rotate secret', 'error');
      return;
    }

    setApps((current) => current.map((row) => row.id === app.id ? withoutSecret(response.data!.app) : row));
    if (!response.data.app.client_secret) {
      showToast('No client secret returned for this app', 'error');
      return;
    }
    setRevealedSecret({
      kind: 'client',
      label: `${response.data.app.name} rotated client secret`,
      value: response.data.app.client_secret,
      warning: response.data.app.warning ?? 'Save this client secret now. It will not be shown again.',
    });
    showToast('Client secret rotated');
  }

  async function handleCreateWebhook(data: { oauthAppId: string; targetUrl: string; events: string[] }) {
    let response;
    try {
      const token = await getPublicWebhookToken(data.oauthAppId);
      response = await api.public.webhooks.create(token, {
        target_url: data.targetUrl,
        event_types: data.events,
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to create webhook', 'error');
      return;
    }

    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to create webhook', 'error');
      return;
    }

    setSubscriptions((current) => [
      { ...withoutWebhookSecret(response.data!), oauth_app_id: data.oauthAppId },
      ...current,
    ]);
    setRevealedSecret({
      kind: 'webhook',
      label: 'Webhook signing secret',
      value: response.data.signing_secret,
      warning: 'Save this signing secret now. It will not be shown again.',
    });
    showToast('Webhook subscription created');
  }

  async function handleRotateWebhookSecret(subscription: PortalWebhookSubscription) {
    if (!confirm('Rotate this webhook signing secret? Subscribers must update their verification secret.')) {
      return;
    }

    let response;
    try {
      const token = await getPublicWebhookToken(subscription.oauth_app_id);
      response = await api.public.webhooks.rotateSecret(token, subscription.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to rotate webhook secret', 'error');
      return;
    }
    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to rotate webhook secret', 'error');
      return;
    }

    setSubscriptions((current) => current.map((row) => (
      row.id === subscription.id ? { ...withoutWebhookSecret(response.data!), oauth_app_id: subscription.oauth_app_id } : row
    )));
    setRevealedSecret({
      kind: 'webhook',
      label: 'Rotated webhook signing secret',
      value: response.data.signing_secret,
      warning: 'Save this signing secret now. It will not be shown again.',
    });
    showToast('Webhook signing secret rotated');
  }

  async function handleUpdateWebhook(subscription: PortalWebhookSubscription, data: { targetUrl?: string; events?: string[]; active?: boolean }) {
    let response;
    try {
      const token = await getPublicWebhookToken(subscription.oauth_app_id);
      response = await api.public.webhooks.update(token, subscription.id, {
        ...(data.targetUrl !== undefined ? { target_url: data.targetUrl } : {}),
        ...(data.events !== undefined ? { event_types: data.events } : {}),
        ...(data.active !== undefined ? { active: data.active } : {}),
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to update webhook', 'error');
      return;
    }

    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to update webhook', 'error');
      return;
    }

    setSubscriptions((current) => current.map((row) => (
      row.id === subscription.id ? { ...response.data!, oauth_app_id: subscription.oauth_app_id } : row
    )));
    showToast('Webhook subscription updated');
  }

  async function handleDeleteWebhook(subscription: PortalWebhookSubscription) {
    if (!confirm('Delete this webhook subscription and its delivery log?')) {
      return;
    }

    let response;
    try {
      const token = await getPublicWebhookToken(subscription.oauth_app_id);
      response = await api.public.webhooks.delete(token, subscription.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to delete webhook', 'error');
      return;
    }
    if (!response.success) {
      showToast(response.error?.message || 'Failed to delete webhook', 'error');
      return;
    }

    setSubscriptions((current) => current.filter((row) => row.id !== subscription.id));
    setDeliveries((current) => current.filter((row) => row.webhook_subscription_id !== subscription.id));
    showToast('Webhook subscription deleted');
  }

  async function handleReplay(delivery: PortalWebhookDelivery) {
    if (!isReplayableDelivery(delivery)) return;

    let response;
    try {
      const token = await getPublicWebhookToken(delivery.oauth_app_id);
      response = await api.public.webhooks.replayDelivery(token, delivery.id);
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Failed to replay delivery', 'error');
      return;
    }
    if (!response.success || !response.data) {
      showToast(response.error?.message || 'Failed to replay delivery', 'error');
      return;
    }

    setDeliveries((current) => current.map((row) => (
      row.id === delivery.id ? { ...response.data!, oauth_app_id: delivery.oauth_app_id } : row
    )));
    showToast('Delivery replayed');
  }

  if (!currentWorkspace) {
    return <CenteredMessage title="Developer Portal" message="No workspace selected" />;
  }

  if (!isWorkspaceAdmin) {
    return <CenteredMessage title="Developer Portal" message="Workspace admin access is required." />;
  }

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-14 items-center justify-between border-b border-border px-6">
        <div>
          <h1 className="text-lg font-semibold text-foreground">Developer Portal</h1>
          <p className="text-xs text-muted">{currentWorkspace.name}</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setRevealedSecret(null);
            loadPortalData();
          }}
          className="rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-border/30"
        >
          Refresh
        </button>
      </header>

      <div className="border-b border-border">
        <nav className="flex px-6">
          <TabButton active={activeTab === 'apps'} onClick={() => setActiveTab('apps')}>Apps</TabButton>
          <TabButton active={activeTab === 'webhooks'} onClick={() => setActiveTab('webhooks')}>Webhooks</TabButton>
          <TabButton active={activeTab === 'deliveries'} onClick={() => setActiveTab('deliveries')}>Delivery Log</TabButton>
          <TabButton active={activeTab === 'audit'} onClick={() => setActiveTab('audit')}>API Audit</TabButton>
        </nav>
      </div>

      <main className="flex-1 overflow-auto p-6 pb-20">
        {revealedSecret && (
          <SecretPanel secret={revealedSecret} onDismiss={() => setRevealedSecret(null)} />
        )}

        {error && (
          <div className="mb-4 rounded-md border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex h-32 items-center justify-center text-muted">Loading...</div>
        ) : (
          <>
            {activeTab === 'apps' && (
              <AppsTab
                apps={apps}
                scopes={availableScopes}
                onCreate={handleCreateApp}
                onRotateSecret={handleRotateAppSecret}
              />
            )}
            {activeTab === 'webhooks' && (
              <WebhooksTab
                apps={webhookCapableApps}
                eventTypes={availableWebhookEventTypes}
                subscriptions={subscriptions}
                onCreate={handleCreateWebhook}
                onRotateSecret={handleRotateWebhookSecret}
                onUpdate={handleUpdateWebhook}
                onDelete={handleDeleteWebhook}
              />
            )}
            {activeTab === 'deliveries' && (
              <DeliveriesTab
                apps={webhookCapableApps}
                eventTypes={availableWebhookEventTypes}
                deliveries={deliveries}
                filters={deliveryPage.filters}
                hasMore={Object.values(deliveryPage.nextCursorsByApp).some(Boolean)}
                loading={deliveryPage.loading}
                rateLimitsByApp={deliveryPage.rateLimitsByApp}
                onFilter={handleApplyDeliveryFilters}
                onLoadMore={handleLoadMoreDeliveries}
                onReplay={handleReplay}
              />
            )}
            {activeTab === 'audit' && (
              <AuditTab
                apps={apps}
                logs={auditLogs}
                hasMore={Boolean(auditNextCursor)}
                onFilter={handleApplyAuditFilters}
                onLoadMore={handleLoadMoreAuditLogs}
              />
            )}
          </>
        )}
      </main>
    </div>
  );
}

async function listAllPublicWebhookSubscriptions(token: string): Promise<PublicWebhookListResult<DeveloperWebhookSubscription>> {
  const subscriptions: DeveloperWebhookSubscription[] = [];
  let cursor: string | undefined;

  do {
    const response = await api.public.webhooks.list(token, {
      limit: PUBLIC_WEBHOOK_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });
    if (!response.success || !response.data) {
      return { success: false, error: response.error };
    }
    subscriptions.push(...response.data.data);
    cursor = response.data.next_cursor ?? undefined;
  } while (cursor);

  return { success: true as const, data: subscriptions };
}

async function listPublicWebhookDeliveriesPage(
  token: string,
  filters: DeliveryFilters,
  cursor?: string
): Promise<PublicWebhookListResult<DeveloperWebhookDelivery>> {
  const response = await api.public.webhooks.listDeliveries(token, {
    limit: PUBLIC_WEBHOOK_DELIVERY_PAGE_LIMIT,
    ...(cursor ? { cursor } : {}),
    ...(filters.statuses.length > 0 ? { statuses: filters.statuses } : {}),
    ...(filters.eventType ? { event_types: [filters.eventType] } : {}),
    ...(filters.createdAfter ? { created_after: new Date(filters.createdAfter).toISOString() } : {}),
    ...(filters.createdBefore ? { created_before: new Date(filters.createdBefore).toISOString() } : {}),
  });
  if (!response.success || !response.data) {
    return { success: false, error: response.error, rateLimit: response.meta?.rate_limit };
  }

  return {
    success: true as const,
    data: response.data.data,
    nextCursor: response.data.next_cursor,
    rateLimit: response.meta?.rate_limit,
  };
}

function compareDeliveriesNewestFirst(a: PortalWebhookDelivery, b: PortalWebhookDelivery): number {
  return new Date(b.attempted_at).getTime() - new Date(a.attempted_at).getTime();
}

function mergeDeliveries(current: PortalWebhookDelivery[], next: PortalWebhookDelivery[]): PortalWebhookDelivery[] {
  const byId = new Map(current.map((delivery) => [delivery.id, delivery]));
  for (const delivery of next) {
    byId.set(delivery.id, delivery);
  }
  return [...byId.values()];
}

function AppsTab({
  apps,
  scopes,
  onCreate,
  onRotateSecret,
}: {
  apps: DeveloperOAuthApp[];
  scopes: DeveloperOAuthScope[];
  onCreate: (data: { name: string; clientType: OAuthClientType; redirectUris: string[]; scopes: string[] }) => Promise<void>;
  onRotateSecret: (app: DeveloperOAuthApp) => Promise<void>;
}) {
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(20rem,24rem)_1fr]">
      <CreateAppForm scopes={scopes} onCreate={onCreate} />
      <section>
        <SectionHeader title="Apps" count={apps.length} />
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-border/20 text-xs uppercase text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Type</th>
                <th className="px-4 py-3 font-medium">Client ID</th>
                <th className="px-4 py-3 font-medium">Scopes</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {apps.map((app) => (
                <tr key={app.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3 font-medium text-foreground">{app.name}</td>
                  <td className="px-4 py-3 text-xs text-muted">{app.client_type}</td>
                  <td className="px-4 py-3 font-mono text-xs text-muted">{app.client_id}</td>
                  <td className="px-4 py-3"><PillList values={app.requested_scopes} /></td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      disabled={app.client_type === 'public'}
                      onClick={() => onRotateSecret(app)}
                      className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {app.client_type === 'public' ? 'No Secret' : 'Rotate Secret'}
                    </button>
                  </td>
                </tr>
              ))}
              {apps.length === 0 && <EmptyRow colSpan={5} message="No apps registered" />}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function WebhooksTab({
  apps,
  eventTypes,
  subscriptions,
  onCreate,
  onRotateSecret,
  onUpdate,
  onDelete,
}: {
  apps: DeveloperOAuthApp[];
  eventTypes: DeveloperWebhookEventType[];
  subscriptions: PortalWebhookSubscription[];
  onCreate: (data: { oauthAppId: string; targetUrl: string; events: string[] }) => Promise<void>;
  onRotateSecret: (subscription: PortalWebhookSubscription) => Promise<void>;
  onUpdate: (subscription: PortalWebhookSubscription, data: { targetUrl?: string; events?: string[]; active?: boolean }) => Promise<void>;
  onDelete: (subscription: PortalWebhookSubscription) => Promise<void>;
}) {
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(20rem,24rem)_1fr]">
      <CreateWebhookForm apps={apps} eventTypes={eventTypes} onCreate={onCreate} />
      <section>
        <SectionHeader title="Webhook Subscriptions" count={subscriptions.length} />
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-border/20 text-xs uppercase text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Target URL</th>
                <th className="px-4 py-3 font-medium">Events</th>
                <th className="px-4 py-3 font-medium">Secret</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {subscriptions.map((subscription) => (
                <WebhookSubscriptionRow
                  key={subscription.id}
                  eventTypes={eventTypes}
                  subscription={subscription}
                  onRotateSecret={onRotateSecret}
                  onUpdate={onUpdate}
                  onDelete={onDelete}
                />
              ))}
              {subscriptions.length === 0 && <EmptyRow colSpan={4} message="No webhook subscriptions" />}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function WebhookSubscriptionRow({
  eventTypes,
  subscription,
  onRotateSecret,
  onUpdate,
  onDelete,
}: {
  eventTypes: DeveloperWebhookEventType[];
  subscription: PortalWebhookSubscription;
  onRotateSecret: (subscription: PortalWebhookSubscription) => Promise<void>;
  onUpdate: (subscription: PortalWebhookSubscription, data: { targetUrl?: string; events?: string[]; active?: boolean }) => Promise<void>;
  onDelete: (subscription: PortalWebhookSubscription) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [targetUrl, setTargetUrl] = useState(subscription.target_url);
  const [events, setEvents] = useState<string[]>(subscription.event_types);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (editing) return;
    setTargetUrl(subscription.target_url);
    setEvents(subscription.event_types);
  }, [editing, subscription.target_url, subscription.event_types]);

  async function handleSave() {
    setSubmitting(true);
    await onUpdate(subscription, {
      targetUrl: targetUrl.trim(),
      events,
    });
    setSubmitting(false);
    setEditing(false);
  }

  return (
    <tr className="border-b border-border last:border-0">
      <td className="max-w-md px-4 py-3">
        {editing ? (
          <input
            aria-label="Webhook target URL"
            required
            value={targetUrl}
            onChange={(event) => setTargetUrl(event.target.value)}
            className={inputClassName}
          />
        ) : (
          <span className="block truncate font-mono text-xs">{subscription.target_url}</span>
        )}
      </td>
      <td className="px-4 py-3">
        {editing ? (
          <CheckboxGroup label="Event Types" values={eventTypes.map((eventType) => eventType.type)} selected={events} onChange={setEvents} />
        ) : (
          <PillList values={subscription.event_types} />
        )}
      </td>
      <td className="px-4 py-3">
        <StatusBadge status={subscription.active ? 'success' : 'pending'} label={subscription.active ? 'active' : 'inactive'} />
        <div className="mt-1 text-xs text-muted">
          v{subscription.signing_secret_version} · {subscription.signing_secret_fingerprint}
        </div>
      </td>
      <td className="px-4 py-3">
        <div className="flex flex-wrap gap-2">
          {editing ? (
            <>
              <button
                type="button"
                disabled={submitting || events.length === 0}
                onClick={handleSave}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Save
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setEditing(false)}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30"
              >
                Edit
              </button>
              <button
                type="button"
                onClick={() => onUpdate(subscription, { active: !subscription.active })}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30"
              >
                {subscription.active ? 'Deactivate' : 'Reactivate'}
              </button>
              <button
                type="button"
                onClick={() => onRotateSecret(subscription)}
                className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30"
              >
                Rotate Secret
              </button>
              <button
                type="button"
                onClick={() => onDelete(subscription)}
                className="rounded-md border border-red-500/40 px-2.5 py-1 text-xs text-red-700 hover:bg-red-500/10"
              >
                Delete
              </button>
            </>
          )}
        </div>
      </td>
    </tr>
  );
}

function DeliveriesTab({
  apps,
  eventTypes,
  deliveries,
  filters,
  hasMore,
  loading,
  rateLimitsByApp,
  onFilter,
  onLoadMore,
  onReplay,
}: {
  apps: DeveloperOAuthApp[];
  eventTypes: DeveloperWebhookEventType[];
  deliveries: PortalWebhookDelivery[];
  filters: DeliveryFilters;
  hasMore: boolean;
  loading: boolean;
  rateLimitsByApp: Record<string, PublicApiRateLimitDiagnostics>;
  onFilter: (filters: DeliveryFilters) => Promise<void>;
  onLoadMore: () => Promise<void>;
  onReplay: (delivery: PortalWebhookDelivery) => Promise<void>;
}) {
  return (
    <div className="space-y-4">
      <DeliveryFiltersForm apps={apps} eventTypes={eventTypes} filters={filters} onFilter={onFilter} />
      <RateLimitDiagnostics apps={apps} rateLimitsByApp={rateLimitsByApp} />
      <section>
        <SectionHeader title="Delivery Log" count={deliveries.length} />
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-border/20 text-xs uppercase text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Event</th>
                <th className="px-4 py-3 font-medium">Target</th>
                <th className="px-4 py-3 font-medium">Response</th>
                <th className="px-4 py-3 font-medium">Retry State</th>
                <th className="px-4 py-3 font-medium">Ids</th>
                <th className="px-4 py-3 font-medium">Attempted</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((delivery) => (
                <tr key={delivery.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3"><StatusBadge status={delivery.status} /></td>
                  <td className="px-4 py-3">{delivery.event_type}</td>
                  <td className="max-w-xs truncate px-4 py-3 font-mono text-xs">{delivery.request_url}</td>
                  <td className="px-4 py-3 text-xs text-muted">
                    <div>{delivery.response_status || delivery.error_message || 'Pending'}</div>
                    <div>{delivery.latency_ms === null ? 'Latency pending' : formatLatency(delivery.latency_ms)}</div>
                    <AttemptHistory delivery={delivery} />
                  </td>
                  <td className="px-4 py-3 text-xs text-muted">
                    <div>Attempt {delivery.attempt_number}</div>
                    <div>{delivery.next_attempt_at ? `Next ${formatDate(delivery.next_attempt_at)}` : delivery.status === 'dlq' ? 'DLQ' : 'No retry scheduled'}</div>
                  </td>
                  <td className="max-w-xs px-4 py-3 font-mono text-[11px] text-muted">
                    <div className="truncate">request {delivery.id}</div>
                    <div className="truncate">event {delivery.platform_event_id}</div>
                    <div className="truncate">idempotency {delivery.idempotency_key}</div>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted">{formatDate(delivery.attempted_at)}</td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      disabled={!isReplayableDelivery(delivery)}
                      onClick={() => onReplay(delivery)}
                      className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      Replay
                    </button>
                  </td>
                </tr>
              ))}
              {deliveries.length === 0 && <EmptyRow colSpan={8} message="No deliveries recorded" />}
            </tbody>
          </table>
        </div>
        {hasMore && (
          <button
            type="button"
            disabled={loading}
            onClick={onLoadMore}
            className="mt-3 rounded-md border border-border px-3 py-2 text-sm hover:bg-border/30 disabled:opacity-60"
          >
            {loading ? 'Loading...' : 'Load more'}
          </button>
        )}
      </section>
    </div>
  );
}

function DeliveryFiltersForm({
  apps,
  eventTypes,
  filters,
  onFilter,
}: {
  apps: DeveloperOAuthApp[];
  eventTypes: DeveloperWebhookEventType[];
  filters: DeliveryFilters;
  onFilter: (filters: DeliveryFilters) => Promise<void>;
}) {
  const [appId, setAppId] = useState(filters.appId);
  const [eventType, setEventType] = useState(filters.eventType);
  const [statuses, setStatuses] = useState<DeveloperWebhookDelivery['status'][]>(filters.statuses);
  const [createdAfter, setCreatedAfter] = useState(filters.createdAfter);
  const [createdBefore, setCreatedBefore] = useState(filters.createdBefore);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    await onFilter({ appId, eventType, statuses, createdAfter, createdBefore });
    setSubmitting(false);
  }

  async function handleReset() {
    setAppId('');
    setEventType('');
    setStatuses([]);
    setCreatedAfter('');
    setCreatedBefore('');
    setSubmitting(true);
    await onFilter({ appId: '', eventType: '', statuses: [], createdAfter: '', createdBefore: '' });
    setSubmitting(false);
  }

  return (
    <form onSubmit={handleSubmit} className="rounded-lg border border-border p-4">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <Field label="App">
          <select value={appId} onChange={(event) => setAppId(event.target.value)} className={inputClassName}>
            <option value="">All apps</option>
            {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
          </select>
        </Field>
        <Field label="Event">
          <select value={eventType} onChange={(event) => setEventType(event.target.value)} className={inputClassName}>
            <option value="">All events</option>
            {eventTypes.map((eventType) => <option key={eventType.type} value={eventType.type}>{eventType.type}</option>)}
          </select>
        </Field>
        <Field label="From">
          <input type="datetime-local" value={createdAfter} onChange={(event) => setCreatedAfter(event.target.value)} className={inputClassName} />
        </Field>
        <Field label="To">
          <input type="datetime-local" value={createdBefore} onChange={(event) => setCreatedBefore(event.target.value)} className={inputClassName} />
        </Field>
      </div>
      <CheckboxGroup
        label="Status"
        values={['pending', 'success', 'failed', 'dlq']}
        selected={statuses}
        onChange={(values) => setStatuses(values as DeveloperWebhookDelivery['status'][])}
      />
      <div className="mt-3 flex gap-2">
        <button type="submit" disabled={submitting} className="rounded-md bg-accent px-3 py-2 text-sm text-white disabled:opacity-60">
          Apply
        </button>
        <button type="button" disabled={submitting} onClick={handleReset} className="rounded-md border border-border px-3 py-2 text-sm hover:bg-border/30 disabled:opacity-60">
          Reset
        </button>
      </div>
    </form>
  );
}

function RateLimitDiagnostics({
  apps,
  rateLimitsByApp,
}: {
  apps: DeveloperOAuthApp[];
  rateLimitsByApp: Record<string, PublicApiRateLimitDiagnostics>;
}) {
  const diagnostics = Object.entries(rateLimitsByApp);
  if (diagnostics.length === 0) return null;

  return (
    <section>
      <SectionHeader title="Rate Limits" count={diagnostics.length} />
      <div className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
        {diagnostics.map(([appId, limits]) => {
          const app = apps.find((candidate) => candidate.id === appId);
          return (
            <div key={appId} className="rounded-lg border border-border p-3 text-sm">
              <div className="font-medium text-foreground">{app?.name ?? appId}</div>
              <div className="mt-1 text-xs text-muted">
                {limits.remaining ?? '?'} / {limits.limit ?? '?'} remaining · reset {limits.reset_seconds ?? '?'}s
              </div>
              {limits.policy && <div className="mt-1 font-mono text-[11px] text-muted">{limits.policy}</div>}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function AuditTab({
  apps,
  logs,
  hasMore,
  onFilter,
  onLoadMore,
}: {
  apps: DeveloperOAuthApp[];
  logs: DeveloperPublicApiAuditLog[];
  hasMore: boolean;
  onFilter: (filters: DeveloperPublicApiAuditLogFilters) => Promise<void>;
  onLoadMore: () => Promise<void>;
}) {
  return (
    <div className="space-y-4">
      <AuditFilters apps={apps} onFilter={onFilter} />
      <section>
        <SectionHeader title="Public API Calls" count={logs.length} />
        <div className="overflow-hidden rounded-lg border border-border">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-border bg-border/20 text-xs uppercase text-muted">
              <tr>
                <th className="px-4 py-3 font-medium">When</th>
                <th className="px-4 py-3 font-medium">App</th>
                <th className="px-4 py-3 font-medium">User</th>
                <th className="px-4 py-3 font-medium">Route</th>
                <th className="px-4 py-3 font-medium">Scope</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Latency</th>
                <th className="px-4 py-3 font-medium">Request ID</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => (
                <tr key={log.id} className="border-b border-border last:border-0">
                  <td className="px-4 py-3 text-xs text-muted">{formatDate(log.created_at)}</td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-foreground">{log.app_name ?? 'Unknown app'}</div>
                    <div className="font-mono text-xs text-muted">{log.client_id ?? log.oauth_app_id ?? 'No app'}</div>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted">{log.user_email ?? log.user_id ?? 'Unknown user'}</td>
                  <td className="max-w-sm px-4 py-3">
                    <div className="truncate font-mono text-xs">{log.route}</div>
                  </td>
                  <td className="px-4 py-3 text-xs text-muted">{log.scope ?? 'none'}</td>
                  <td className="px-4 py-3"><HttpStatusBadge status={log.status} /></td>
                  <td className="px-4 py-3 text-xs text-muted">{formatLatency(log.latency_ms)}</td>
                  <td className="max-w-xs truncate px-4 py-3 font-mono text-xs text-muted">{log.request_id}</td>
                </tr>
              ))}
              {logs.length === 0 && <EmptyRow colSpan={8} message="No public API calls recorded" />}
            </tbody>
          </table>
        </div>
        {hasMore && (
          <button
            type="button"
            onClick={onLoadMore}
            className="mt-3 rounded-md border border-border px-3 py-2 text-sm hover:bg-border/30"
          >
            Load more
          </button>
        )}
      </section>
    </div>
  );
}

function AuditFilters({
  apps,
  onFilter,
}: {
  apps: DeveloperOAuthApp[];
  onFilter: (filters: DeveloperPublicApiAuditLogFilters) => Promise<void>;
}) {
  const [appId, setAppId] = useState('');
  const [route, setRoute] = useState('');
  const [scope, setScope] = useState('');
  const [status, setStatus] = useState('');
  const [requestId, setRequestId] = useState('');
  const [minLatency, setMinLatency] = useState('');
  const [maxLatency, setMaxLatency] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    await onFilter({
      ...(appId ? { app_id: appId } : {}),
      ...(route.trim() ? { route: route.trim() } : {}),
      ...(scope.trim() ? { scope: scope.trim() } : {}),
      ...(status ? { status: Number(status) } : {}),
      ...(requestId.trim() ? { request_id: requestId.trim() } : {}),
      ...(minLatency ? { min_latency_ms: Number(minLatency) } : {}),
      ...(maxLatency ? { max_latency_ms: Number(maxLatency) } : {}),
    });
    setSubmitting(false);
  }

  async function handleReset() {
    setAppId('');
    setRoute('');
    setScope('');
    setStatus('');
    setRequestId('');
    setMinLatency('');
    setMaxLatency('');
    setSubmitting(true);
    await onFilter({});
    setSubmitting(false);
  }

  return (
    <form onSubmit={handleSubmit} className="rounded-lg border border-border p-4">
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        <Field label="App">
          <select value={appId} onChange={(event) => setAppId(event.target.value)} className={inputClassName}>
            <option value="">All apps</option>
            {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
          </select>
        </Field>
        <Field label="Route">
          <input value={route} onChange={(event) => setRoute(event.target.value)} className={inputClassName} placeholder="GET /api/v1/documents" />
        </Field>
        <Field label="Scope">
          <input value={scope} onChange={(event) => setScope(event.target.value)} className={inputClassName} placeholder="documents:read" />
        </Field>
        <Field label="Status">
          <input inputMode="numeric" value={status} onChange={(event) => setStatus(event.target.value)} className={inputClassName} placeholder="200" />
        </Field>
        <Field label="Request ID">
          <input value={requestId} onChange={(event) => setRequestId(event.target.value)} className={inputClassName} />
        </Field>
        <Field label="Min latency ms">
          <input inputMode="decimal" value={minLatency} onChange={(event) => setMinLatency(event.target.value)} className={inputClassName} />
        </Field>
        <Field label="Max latency ms">
          <input inputMode="decimal" value={maxLatency} onChange={(event) => setMaxLatency(event.target.value)} className={inputClassName} />
        </Field>
        <div className="mt-3 flex items-end gap-2">
          <button type="submit" disabled={submitting} className="rounded-md bg-accent px-3 py-2 text-sm text-white disabled:opacity-60">
            Apply
          </button>
          <button type="button" disabled={submitting} onClick={handleReset} className="rounded-md border border-border px-3 py-2 text-sm hover:bg-border/30 disabled:opacity-60">
            Reset
          </button>
        </div>
      </div>
    </form>
  );
}

function CreateAppForm({
  scopes: availableScopes,
  onCreate,
}: {
  scopes: DeveloperOAuthScope[];
  onCreate: (data: { name: string; clientType: OAuthClientType; redirectUris: string[]; scopes: string[] }) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [clientType, setClientType] = useState<OAuthClientType>('confidential');
  const [redirectUris, setRedirectUris] = useState('');
  const [scopes, setScopes] = useState<string[]>(['documents:read', 'webhooks:manage']);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    await onCreate({
      name: name.trim(),
      clientType,
      redirectUris: splitLines(redirectUris),
      scopes,
    });
    setName('');
    setRedirectUris('');
    setSubmitting(false);
  }

  return (
    <form onSubmit={handleSubmit} className="rounded-lg border border-border p-4">
      <h2 className="text-sm font-semibold text-foreground">Create App</h2>
      <Field label="Name">
        <input required value={name} onChange={(event) => setName(event.target.value)} className={inputClassName} />
      </Field>
      <Field label="Client Type">
        <select value={clientType} onChange={(event) => setClientType(event.target.value as OAuthClientType)} className={inputClassName}>
          <option value="confidential">Confidential</option>
          <option value="public">Public</option>
        </select>
      </Field>
      <Field label="Redirect URIs">
        <textarea
          required
          value={redirectUris}
          onChange={(event) => setRedirectUris(event.target.value)}
          className={`${inputClassName} min-h-24`}
        />
      </Field>
      <CheckboxGroup label="Scopes" values={availableScopes.map((scope) => scope.name)} selected={scopes} onChange={setScopes} />
      <button type="submit" disabled={submitting} className="mt-4 rounded-md bg-accent px-3 py-2 text-sm text-white disabled:opacity-60">
        Create App
      </button>
    </form>
  );
}

function CreateWebhookForm({
  apps,
  eventTypes,
  onCreate,
}: {
  apps: DeveloperOAuthApp[];
  eventTypes: DeveloperWebhookEventType[];
  onCreate: (data: { oauthAppId: string; targetUrl: string; events: string[] }) => Promise<void>;
}) {
  const [oauthAppId, setOauthAppId] = useState('');
  const [targetUrl, setTargetUrl] = useState('');
  const [events, setEvents] = useState<string[]>(['document.created']);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!oauthAppId && apps[0]) setOauthAppId(apps[0].id);
  }, [apps, oauthAppId]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    await onCreate({ oauthAppId, targetUrl: targetUrl.trim(), events });
    setTargetUrl('');
    setSubmitting(false);
  }

  return (
    <form onSubmit={handleSubmit} className="rounded-lg border border-border p-4">
      <h2 className="text-sm font-semibold text-foreground">Create Subscription</h2>
      <Field label="Owning App">
        <select required value={oauthAppId} onChange={(event) => setOauthAppId(event.target.value)} className={inputClassName}>
          <option value="" disabled>Select app</option>
          {apps.map((app) => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select>
      </Field>
      <Field label="Target URL">
        <input required value={targetUrl} onChange={(event) => setTargetUrl(event.target.value)} className={inputClassName} />
      </Field>
      <CheckboxGroup label="Event Types" values={eventTypes.map((eventType) => eventType.type)} selected={events} onChange={setEvents} />
      <button type="submit" disabled={submitting || !oauthAppId || events.length === 0} className="mt-4 rounded-md bg-accent px-3 py-2 text-sm text-white disabled:opacity-60">
        Create Webhook
      </button>
    </form>
  );
}

async function copyTextToClipboard(value: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall back for browsers that expose Clipboard API but deny this call.
    }
  }

  return copyTextWithHiddenTextarea(value);
}

function copyTextWithHiddenTextarea(value: string): boolean {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') {
    return false;
  }

  const previousActiveElement = document.activeElement;
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);

  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (typeof HTMLElement !== 'undefined' && previousActiveElement instanceof HTMLElement) {
      previousActiveElement.focus();
    }
  }
}

function SecretPanel({ secret, onDismiss }: { secret: RevealedSecret; onDismiss: () => void }) {
  const { showToast } = useToast();

  return (
    <section className="mb-6 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{secret.label}</h2>
          <p className="mt-1 text-sm text-muted">{secret.warning}</p>
        </div>
        <button type="button" onClick={onDismiss} className="rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30">
          Dismiss
        </button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-background p-3">
        <code className="break-all font-mono text-sm text-foreground">{secret.value}</code>
        <button
          type="button"
          onClick={async () => {
            const copied = await copyTextToClipboard(secret.value);
            if (copied) {
              showToast('Secret copied');
            } else {
              showToast('Unable to copy secret', 'error');
            }
          }}
          className="ml-auto rounded-md border border-border px-2.5 py-1 text-xs hover:bg-border/30"
        >
          Copy
        </button>
      </div>
    </section>
  );
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'border-b-2 px-4 py-3 text-sm font-medium transition-colors',
        active ? 'border-accent text-accent' : 'border-transparent text-muted hover:border-border/50 hover:text-foreground'
      )}
    >
      {children}
    </button>
  );
}

function SectionHeader({ title, count }: { title: string; count: number }) {
  return (
    <div className="mb-3 flex items-center gap-2">
      <h2 className="text-sm font-semibold text-foreground">{title}</h2>
      <span className="rounded-full bg-border px-2 py-0.5 text-xs text-muted">{count}</span>
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="mt-3 block text-sm">
      <span className="mb-1 block text-xs font-medium text-muted">{label}</span>
      {children}
    </label>
  );
}

function CheckboxGroup({
  label,
  values,
  selected,
  onChange,
}: {
  label: string;
  values: string[];
  selected: string[];
  onChange: (values: string[]) => void;
}) {
  return (
    <div className="mt-3 space-y-2">
      <div className="text-xs font-medium text-muted">{label}</div>
      {values.map((value) => (
        <label key={value} className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={selected.includes(value)}
            onChange={(event) => {
              onChange(event.target.checked
                ? [...selected, value]
                : selected.filter((scope) => scope !== value));
            }}
          />
          <span>{value}</span>
        </label>
      ))}
    </div>
  );
}

function PillList({ values }: { values: string[] }) {
  return (
    <div className="flex flex-wrap gap-1">
      {values.map((value) => (
        <span key={value} className="rounded-full bg-border/60 px-2 py-0.5 text-xs text-muted">{value}</span>
      ))}
    </div>
  );
}

function StatusBadge({ status, label }: { status: DeveloperWebhookDelivery['status']; label?: string }) {
  return (
    <span className={cn(
      'rounded-full px-2 py-0.5 text-xs font-medium',
      status === 'success' && 'bg-green-500/15 text-green-700',
      status === 'failed' && 'bg-amber-500/15 text-amber-700',
      status === 'dlq' && 'bg-red-500/15 text-red-700',
      status === 'pending' && 'bg-border text-muted'
    )}>
      {label ?? status}
    </span>
  );
}

function HttpStatusBadge({ status }: { status: number }) {
  return (
    <span className={cn(
      'rounded-full px-2 py-0.5 text-xs font-medium',
      status >= 200 && status < 300 && 'bg-green-500/15 text-green-700',
      status >= 300 && status < 400 && 'bg-border text-muted',
      status >= 400 && status < 500 && 'bg-amber-500/15 text-amber-700',
      status >= 500 && 'bg-red-500/15 text-red-700'
    )}>
      {status}
    </span>
  );
}

function EmptyRow({ colSpan, message }: { colSpan: number; message: string }) {
  return (
    <tr>
      <td colSpan={colSpan} className="px-4 py-8 text-center text-sm text-muted">{message}</td>
    </tr>
  );
}

function CenteredMessage({ title, message }: { title: string; message: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2">
      <h1 className="text-xl font-medium text-foreground">{title}</h1>
      <p className="text-muted">{message}</p>
    </div>
  );
}

function splitLines(value: string): string[] {
  return value.split(/\r?\n|,/).map((item) => item.trim()).filter(Boolean);
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

function formatLatency(value: number): string {
  return `${Number.isInteger(value) ? value : value.toFixed(1)} ms`;
}

function AttemptHistory({ delivery }: { delivery: DeveloperWebhookDelivery }) {
  const attempts = delivery.attempts ?? [];
  if (attempts.length === 0) {
    return <div className="mt-1 text-[11px]">Attempt {delivery.attempt_number}</div>;
  }
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {attempts.map((attempt) => (
        <span
          key={attempt.id}
          className="rounded border border-border px-1.5 py-0.5 text-[11px]"
          title={attempt.response_excerpt || attempt.error_message || undefined}
        >
          #{attempt.attempt_number} {attempt.status}{' '}
          {attempt.response_status ?? attempt.error_message ?? ''}
        </span>
      ))}
    </div>
  );
}

function isReplayableDelivery(delivery: DeveloperWebhookDelivery): boolean {
  return REPLAYABLE_DELIVERY_STATUSES.includes(delivery.status);
}

function withoutSecret(app: DeveloperOAuthApp & { client_secret?: string; warning?: string }): DeveloperOAuthApp {
  const { client_secret: _clientSecret, warning: _warning, ...safeApp } = app;
  return safeApp;
}

function withoutWebhookSecret(
  subscription: DeveloperWebhookSubscription & { signing_secret?: string; warning?: string }
): DeveloperWebhookSubscription {
  const { signing_secret: _signingSecret, warning: _warning, ...safeSubscription } = subscription;
  return safeSubscription;
}
