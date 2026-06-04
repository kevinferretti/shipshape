import { describe, expect, it, vi } from 'vitest';
import {
  buildSlackInstallUrl,
  exchangeSlackOAuthCode,
  formatShipEventForSlack,
  postSlackMessage,
} from '../slack.js';

describe('Slack Plugforge example', () => {
  it('builds a Slack OAuth install URL without embedding client secrets', () => {
    const url = new URL(buildSlackInstallUrl({
      clientId: '123.abc',
      redirectUri: 'https://ship.example.com/slack/callback',
      scopes: ['chat:write', 'channels:read'],
      state: 'state-123',
    }));

    expect(url.origin).toBe('https://slack.com');
    expect(url.pathname).toBe('/oauth/v2/authorize');
    expect(url.searchParams.get('client_id')).toBe('123.abc');
    expect(url.searchParams.get('redirect_uri')).toBe('https://ship.example.com/slack/callback');
    expect(url.searchParams.get('scope')).toBe('chat:write,channels:read');
    expect(url.searchParams.get('state')).toBe('state-123');
    expect(url.searchParams.has('client_secret')).toBe(false);
  });

  it('exchanges a Slack OAuth code through oauth.v2.access', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      access_token: 'xoxb-secret',
    }), { status: 200 }));

    await expect(exchangeSlackOAuthCode({
      code: 'code-1',
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'https://ship.example.com/slack/callback',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).resolves.toMatchObject({ ok: true });

    expect(fetchImpl).toHaveBeenCalledWith('https://slack.com/api/oauth.v2.access', expect.objectContaining({
      method: 'POST',
    }));
    const body = fetchImpl.mock.calls[0]?.[1]?.body as URLSearchParams;
    expect(body.get('code')).toBe('code-1');
    expect(body.get('client_secret')).toBe('secret-1');
  });

  it('posts verified Ship event text to Slack chat.postMessage', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, ts: '1.2' }), { status: 200 }));

    await postSlackMessage({
      token: 'xoxb-secret',
      channel: 'C123',
      text: 'Ship event received',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledWith('https://slack.com/api/chat.postMessage', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ authorization: 'Bearer xoxb-secret' }),
      body: JSON.stringify({ channel: 'C123', text: 'Ship event received' }),
    }));
  });

  it('formats supported Ship webhook events for channel messages', () => {
    expect(formatShipEventForSlack({
      type: 'document.created',
      data: { document: { id: 'doc-1', title: 'Launch notes' } },
    })).toBe('Ship document created: Launch notes (doc-1)');

    expect(formatShipEventForSlack({
      type: 'issue.assigned',
      data: { issue: { id: 'issue-1', title: 'Fix login', assignee_id: 'user-1' } },
    })).toBe('Ship issue assigned: Fix login (issue-1) to user-1');
  });
});
