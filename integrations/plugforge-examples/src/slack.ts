import { ShipClient, verifyWebhook } from '@ship/sdk';
import type { WebhookEventType } from '@ship/sdk';
import { requiredEnv, optionalNumberEnv } from './env.js';
import { startWebhookServer } from './http.js';

export type SlackOAuthConfig = {
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
};

export function buildSlackInstallUrl(config: SlackOAuthConfig): string {
  const url = new URL('https://slack.com/oauth/v2/authorize');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', config.scopes.join(','));
  url.searchParams.set('state', config.state);
  return url.toString();
}

export async function exchangeSlackOAuthCode(input: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const body = new URLSearchParams({
    code: input.code,
    client_id: input.clientId,
    client_secret: input.clientSecret,
    redirect_uri: input.redirectUri,
  });
  const response = await fetchImpl('https://slack.com/api/oauth.v2.access', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  return parseJsonResponse(response, 'Slack OAuth exchange failed');
}

export async function postSlackMessage(input: {
  token: string;
  channel: string;
  text: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${input.token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ channel: input.channel, text: input.text }),
  });
  return parseJsonResponse(response, 'Slack message post failed');
}

export function formatShipEventForSlack(event: unknown): string {
  const payload = event as { type?: string; data?: Record<string, unknown> };
  if (payload.type === 'document.created') {
    const document = payload.data?.document as { id?: string; title?: string } | undefined;
    return `Ship document created: ${document?.title ?? 'Untitled'} (${document?.id ?? 'unknown id'})`;
  }
  if (payload.type === 'issue.assigned') {
    const issue = payload.data?.issue as { id?: string; title?: string; assignee_id?: string } | undefined;
    return `Ship issue assigned: ${issue?.title ?? 'Untitled'} (${issue?.id ?? 'unknown id'}) to ${issue?.assignee_id ?? 'unknown assignee'}`;
  }
  return `Ship event received: ${payload.type ?? 'unknown'}`;
}

export async function runSlackWebhookBridge(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const client = new ShipClient({
    baseUrl: env.SHIP_BASE_URL ?? 'http://localhost:3000',
    token: requiredEnv('SHIP_TOKEN', env),
  });
  const port = optionalNumberEnv('PORT', 8787, env);
  const path = env.SLACK_SHIP_WEBHOOK_PATH ?? '/ship/slack/webhook';
  const targetUrl = requiredEnv('SHIP_WEBHOOK_TARGET_URL', env);
  const eventTypes = parseEventTypes(env.SHIP_WEBHOOK_EVENTS ?? 'document.created,issue.assigned');
  const subscription = await client.webhooks.create({ target_url: targetUrl, event_types: eventTypes });

  await startWebhookServer({
    port,
    path,
    handler: async ({ headers, rawBody }) => {
      if (!verifyWebhook(headers, rawBody, subscription.signing_secret)) {
        return { status: 400, body: JSON.stringify({ ok: false, error: 'invalid_ship_signature' }) };
      }
      const payload = JSON.parse(rawBody.toString('utf8')) as unknown;
      await postSlackMessage({
        token: requiredEnv('SLACK_BOT_TOKEN', env),
        channel: requiredEnv('SLACK_CHANNEL_ID', env),
        text: formatShipEventForSlack(payload),
      });
      return { status: 202, body: JSON.stringify({ ok: true }) };
    },
  });

  console.log(JSON.stringify({
    integration: 'slack',
    listening_on: `http://0.0.0.0:${port}${path}`,
    ship_webhook_subscription_id: subscription.id,
    event_types: subscription.event_types,
  }));
}

function parseEventTypes(value: string): WebhookEventType[] {
  return value.split(',').map((event) => event.trim()).filter(Boolean) as WebhookEventType[];
}

async function parseJsonResponse(response: Response, message: string): Promise<unknown> {
  const body = await response.json() as { ok?: boolean; error?: string };
  if (!response.ok || body.ok === false) {
    throw new Error(`${message}: ${body.error ?? response.status}`);
  }
  return body;
}
