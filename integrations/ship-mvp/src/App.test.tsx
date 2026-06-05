import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  App,
  mvpRequirements,
  postMvpProofItems,
  prdProofAreas,
} from './App';

describe('Ship PRD proof app', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('renders the full PRD proof areas and keeps MVP gates as baseline context', () => {
    render(<App />);

    expect(screen.getByRole('heading', { name: 'PRD proof areas' })).toBeInTheDocument();
    expect(screen.getByText('6 proof areas')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'The original hard gates are the foundation, not the story.' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Time to first event' })).toBeInTheDocument();

    expect(prdProofAreas).toHaveLength(6);
    expect(prdProofAreas.map((area) => area.eyebrow)).toEqual([
      'Contract layer',
      'OAuth for terminals',
      'Event delivery',
      'Developer experience',
      'Production guardrails',
      'Architecture payoff',
    ]);

    expect(mvpRequirements).toHaveLength(10);
    expect(mvpRequirements.map((requirement) => requirement.title)).toEqual([
      'OAuth app registration',
      'Authorization Code + PKCE',
      'Bearer token middleware',
      'Documents resource',
      'Consistent ApiError shape',
      'ScopeRegistry as data',
      'Generated OpenAPI 3.1',
      'Typed SDK skeleton',
      'Regression guardrails',
      'Public deployment proof',
    ]);
    expect(mvpRequirements.some((requirement) => /ttfe|time-to-first-event/i.test(requirement.title))).toBe(false);
  });

  it('keeps TTFE in the final drill stages instead of the MVP gate list', () => {
    expect(postMvpProofItems.some((item) => /signed|idempotency|device/i.test(item))).toBe(true);
    expect(prdProofAreas.some((area) => /webhook|device|sdk|audit/i.test(area.summary))).toBe(true);
  });

  it('shows the OAuth callback capture when redirected back with an authorization code', () => {
    window.history.pushState({}, '', '/?code=ship_code_123&state=mvp-demo-test');

    render(<App />);

    expect(screen.getByRole('heading', { name: 'Authorization code captured' })).toBeInTheDocument();
    expect(screen.getByText('ship_code_123')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Exchange for token' })).toBeInTheDocument();
  });

  it('generates the browser SDK Authorization Code + PKCE authorize URL', async () => {
    render(<App />);

    fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'ship_oac_browser_demo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate PKCE' }));

    expect(await screen.findByText('code_verifier')).toBeInTheDocument();
    expect(screen.getByText('code_challenge')).toBeInTheDocument();
    expect(screen.getByText('authorize_url')).toBeInTheDocument();

    const authorizeLink = await screen.findByRole('link', { name: 'Open authorize URL' });
    const authorizeUrl = new URL(authorizeLink.getAttribute('href') ?? '');
    expect(authorizeUrl.pathname).toBe('/oauth/authorize');
    expect(authorizeUrl.searchParams.get('client_id')).toBe('ship_oac_browser_demo');
    expect(authorizeUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authorizeUrl.searchParams.get('scope')).toBe('documents:read documents:write issues:read sprints:read webhooks:manage');
  });

  it('exchanges an OAuth callback through the browser SDK and stores the token set', async () => {
    window.localStorage.setItem('ship-mvp:client-id', 'ship_oac_browser_demo');
    window.localStorage.setItem('ship-mvp:pkce-state', 'mvp-demo-test');
    window.localStorage.setItem('ship-mvp:pkce-flow', JSON.stringify({
      verifier: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI',
      challenge: 'saved_challenge',
      state: 'mvp-demo-test',
      authorizeUrl: 'https://ship.demos.kevinferretti.com/oauth/authorize',
    }));
    window.history.pushState({}, '', '/?code=ship_code_123&state=mvp-demo-test');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/oauth/token')) {
        return new Response(JSON.stringify({
          access_token: 'ship_access_browser_demo',
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'documents:read documents:write',
          refresh_token: 'ship_refresh_browser_demo',
          token_id: 'tok_browser_demo',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/api/v1/me')) {
        return new Response(JSON.stringify({
          app: { id: 'app_1', clientId: 'ship_oac_browser_demo', name: 'Browser demo' },
          user: { id: 'user_1', email: 'demo@example.com', name: 'Demo User' },
          workspace: { id: 'workspace_1', name: 'Demo Workspace', role: 'admin' },
          scopes: ['documents:read', 'documents:write'],
          token_id: 'tok_browser_demo',
          request_id: 'req_browser_demo',
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Exchange for token' }));

    expect(await screen.findByText('Access token captured by SDK')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(window.localStorage.getItem('ship-mvp:sdk-token-set') ?? '{}')).toMatchObject({
      accessToken: 'ship_access_browser_demo',
      refreshToken: 'ship_refresh_browser_demo',
      clientId: 'ship_oac_browser_demo',
      scope: ['documents:read', 'documents:write'],
    });
    await waitFor(() => {
      expect(window.localStorage.getItem('ship-mvp:token')).toBe('ship_access_browser_demo');
    });
  });

  it('rejects an OAuth callback with a saved PKCE state but no callback state', async () => {
    window.localStorage.setItem('ship-mvp:client-id', 'ship_oac_browser_demo');
    window.localStorage.setItem('ship-mvp:pkce-state', 'mvp-demo-test');
    window.localStorage.setItem('ship-mvp:pkce-flow', JSON.stringify({
      verifier: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHI',
      challenge: 'saved_challenge',
      state: 'mvp-demo-test',
      authorizeUrl: 'https://ship.demos.kevinferretti.com/oauth/authorize',
    }));
    window.history.pushState({}, '', '/?code=ship_code_123');

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Exchange for token' }));

    expect(await screen.findByText('State mismatch')).toBeInTheDocument();
    expect(screen.getByText('The callback state is missing or does not match the state generated with this PKCE verifier.')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
