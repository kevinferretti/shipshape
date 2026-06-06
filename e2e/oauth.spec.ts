import crypto from 'crypto';
import { expect } from '@playwright/test';
import { test } from './fixtures/isolated-env';

type OAuthApp = {
  client_id: string;
  client_secret: string;
};

const clientOrigin = 'http://localhost:31337';
const redirectUri = `${clientOrigin}/oauth/callback`;

test.describe('OAuth authorization code + PKCE browser flow', () => {
  test.beforeEach(async ({ page }) => {
    await page.context().clearCookies();
  });

  test('completes authorize, consent, token, and public /api/v1/me in a browser', async ({ page }) => {
    await login(page);
    const shipOrigin = new URL(page.url()).origin;
    const oauthApp = await createOAuthApp(page, shipOrigin);
    await registerClientCallback(page);

    const pkce = createPkce();
    await page.goto(buildAuthorizeUrl(shipOrigin, oauthApp.client_id, pkce.challenge, 'browser_full_flow'));

    await expect(page.getByRole('heading', { name: /authorize e2e oauth client/i })).toBeVisible({ timeout: 10000 });
    const callbackRequestPromise = waitForOAuthCallback(page, 'browser_full_flow');
    await page.getByRole('button', { name: 'Authorize' }).click();

    const callbackUrl = (await callbackRequestPromise).url();
    expect(callbackUrl).toMatch(new RegExp(`${escapeRegExp(redirectUri)}\\?code=pf_code_.*state=browser_full_flow`));
    const authorizationCode = new URL(callbackUrl).searchParams.get('code');
    expect(authorizationCode).toBeTruthy();

    const accessToken = await exchangeCodeForToken(shipOrigin, oauthApp, pkce.verifier, authorizationCode!);
    const me = await page.request.get(`${shipOrigin}/api/v1/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'x-request-id': 'e2e_oauth_full_browser',
      },
    });

    expect(me.status()).toBe(200);
    const body = await me.json();
    expect(body.app.clientId).toBe(oauthApp.client_id);
    expect(body.user.email).toBe('dev@ship.local');
    expect(body.workspace.name).toBe('Test Workspace');
    expect(body.scopes).toEqual(['documents:read']);
    expect(body.request_id).toBe('e2e_oauth_full_browser');
  });

  test('resumes a third-party-origin authorization request after frontend login', async ({ page }) => {
    await login(page);
    const shipOrigin = new URL(page.url()).origin;
    const oauthApp = await createOAuthApp(page, shipOrigin);
    await page.context().clearCookies();

    const pkce = createPkce();
    const authorizeUrl = buildAuthorizeUrl(
      shipOrigin,
      oauthApp.client_id,
      pkce.challenge,
      'browser_third_party_continue'
    );
    await registerThirdPartyStartPage(page, authorizeUrl);

    await page.goto(`${clientOrigin}/oauth/start`);
    await page.getByRole('link', { name: 'Connect Ship' }).click();

    await expectLoginReturnToAuthorizeResume(page);
    await page.locator('#email').fill('dev@ship.local');
    await page.locator('#password').fill('admin123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();

    await expect(page.getByRole('heading', { name: /authorize e2e oauth client/i })).toBeVisible({ timeout: 10000 });
    const callbackRequestPromise = waitForOAuthCallback(page, 'browser_third_party_continue');
    await page.getByRole('button', { name: 'Authorize' }).click();

    const callbackUrl = (await callbackRequestPromise).url();
    expect(callbackUrl).toMatch(new RegExp(`${escapeRegExp(redirectUri)}\\?code=pf_code_.*state=browser_third_party_continue`));
    const authorizationCode = new URL(callbackUrl).searchParams.get('code');
    expect(authorizationCode).toBeTruthy();

    const accessToken = await exchangeCodeForToken(shipOrigin, oauthApp, pkce.verifier, authorizationCode!);
    const me = await page.request.get(`${shipOrigin}/api/v1/me`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'x-request-id': 'e2e_oauth_third_party_continue',
      },
    });

    expect(me.status()).toBe(200);
    const body = await me.json();
    expect(body.user.email).toBe('dev@ship.local');
    expect(body.request_id).toBe('e2e_oauth_third_party_continue');
  });

  test('rejects a browser authorization code exchange with a wrong PKCE verifier', async ({ page }) => {
    await login(page);
    const shipOrigin = new URL(page.url()).origin;
    const oauthApp = await createOAuthApp(page, shipOrigin);
    await registerClientCallback(page);

    const pkce = createPkce();
    await page.goto(buildAuthorizeUrl(shipOrigin, oauthApp.client_id, pkce.challenge, 'browser_bad_pkce'));

    await expect(page.getByRole('heading', { name: /authorize e2e oauth client/i })).toBeVisible({ timeout: 10000 });
    const callbackRequestPromise = waitForOAuthCallback(page, 'browser_bad_pkce');
    await page.getByRole('button', { name: 'Authorize' }).click();

    const callbackUrl = (await callbackRequestPromise).url();
    expect(callbackUrl).toMatch(new RegExp(`${escapeRegExp(redirectUri)}\\?code=pf_code_.*state=browser_bad_pkce`));
    const authorizationCode = new URL(callbackUrl).searchParams.get('code');
    expect(authorizationCode).toBeTruthy();

    const badVerifierResponse = await exchangeCodeForTokenResponse(
      shipOrigin,
      oauthApp,
      `wrong-${pkce.verifier}`,
      authorizationCode!
    );
    expect(badVerifierResponse.status).toBe(400);
    const badVerifierBody = await badVerifierResponse.json();
    expect(badVerifierBody).toEqual({
      error: 'invalid_grant',
      error_description: 'PKCE verifier is invalid',
    });
    expect(badVerifierBody.access_token).toBeUndefined();
    expect(badVerifierBody.refresh_token).toBeUndefined();
  });
});

async function login(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/login');
  await page.locator('#email').fill('dev@ship.local');
  await page.locator('#password').fill('admin123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).not.toHaveURL(/\/login/, { timeout: 10000 });
}

async function createOAuthApp(
  page: import('@playwright/test').Page,
  shipOrigin: string
): Promise<OAuthApp> {
  const csrf = await page.request.get(`${shipOrigin}/api/csrf-token`);
  expect(csrf.status()).toBe(200);
  const { token } = await csrf.json();

  const response = await page.request.post(`${shipOrigin}/api/developer/oauth-apps`, {
    headers: { 'x-csrf-token': token },
    data: {
      name: 'E2E OAuth Client',
      redirect_uris: [redirectUri],
      requested_scopes: ['documents:read'],
    },
  });

  expect(response.status()).toBe(201);
  const body = await response.json();
  return {
    client_id: body.data.app.client_id,
    client_secret: body.data.app.client_secret,
  };
}

async function registerClientCallback(page: import('@playwright/test').Page): Promise<void> {
  await page.context().route(new RegExp(`^${escapeRegExp(clientOrigin)}/oauth/callback(?:\\?.*)?$`), route => {
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>OAuth callback</title><h1>OAuth callback</h1>',
    });
  });
}

async function registerThirdPartyStartPage(
  page: import('@playwright/test').Page,
  authorizeUrl: string
): Promise<void> {
  await registerClientCallback(page);
  await page.context().route(new RegExp(`^${escapeRegExp(clientOrigin)}/oauth/start$`), route => {
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: `<!doctype html>
        <title>Third-party app</title>
        <a href="${escapeAttribute(authorizeUrl)}">Connect Ship</a>`,
    });
  });
}

async function waitForOAuthCallback(
  page: import('@playwright/test').Page,
  state: string
): Promise<import('@playwright/test').Request> {
  return page.waitForRequest((request) => {
    const url = new URL(request.url());
    return `${url.origin}${url.pathname}` === redirectUri
      && url.searchParams.get('state') === state
      && url.searchParams.get('code')?.startsWith('pf_code_');
  }, { timeout: 10000 });
}

async function expectLoginReturnToAuthorizeResume(page: import('@playwright/test').Page): Promise<void> {
  await expect(page).toHaveURL(/\/login\?returnTo=/, { timeout: 10000 });
  const returnTo = new URL(page.url()).searchParams.get('returnTo');
  expect(returnTo).toMatch(/^\/oauth\/authorize\/resume\?request_id=/);
}

async function exchangeCodeForToken(
  shipOrigin: string,
  oauthApp: OAuthApp,
  verifier: string,
  authorizationCode: string
): Promise<string> {
  const response = await exchangeCodeForTokenResponse(shipOrigin, oauthApp, verifier, authorizationCode);

  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.access_token).toMatch(/^pf_at_/);
  return body.access_token;
}

async function exchangeCodeForTokenResponse(
  shipOrigin: string,
  oauthApp: OAuthApp,
  verifier: string,
  authorizationCode: string
): Promise<Response> {
  return fetch(`${shipOrigin}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authorizationCode,
      redirect_uri: redirectUri,
      client_id: oauthApp.client_id,
      client_secret: oauthApp.client_secret,
      code_verifier: verifier,
    }),
  });
}

function createPkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function buildAuthorizeUrl(
  shipOrigin: string,
  clientId: string,
  challenge: string,
  state: string
): string {
  const url = new URL('/oauth/authorize', shipOrigin);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', 'documents:read');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
