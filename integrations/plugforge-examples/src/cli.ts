#!/usr/bin/env node
import { buildSlackInstallUrl, exchangeSlackOAuthCode, runSlackWebhookBridge } from './slack.js';
import { runGitHubPullRequestBridge } from './github.js';
import { requiredEnv } from './env.js';

async function main(): Promise<void> {
  const [integration, command] = process.argv.slice(2);

  if (integration === 'slack' && command === 'install-url') {
    console.log(buildSlackInstallUrl({
      clientId: requiredEnv('SLACK_CLIENT_ID'),
      redirectUri: requiredEnv('SLACK_REDIRECT_URI'),
      scopes: (process.env.SLACK_SCOPES ?? 'chat:write').split(',').map((scope) => scope.trim()),
      state: requiredEnv('SLACK_OAUTH_STATE'),
    }));
    return;
  }

  if (integration === 'slack' && command === 'exchange-code') {
    const result = await exchangeSlackOAuthCode({
      code: requiredEnv('SLACK_OAUTH_CODE'),
      clientId: requiredEnv('SLACK_CLIENT_ID'),
      clientSecret: requiredEnv('SLACK_CLIENT_SECRET'),
      redirectUri: requiredEnv('SLACK_REDIRECT_URI'),
    });
    console.log(JSON.stringify({ ok: true, slack_response: redactSlackToken(result) }));
    return;
  }

  if (integration === 'slack' && command === 'listen') {
    await runSlackWebhookBridge();
    return;
  }

  if (integration === 'github' && command === 'listen') {
    await runGitHubPullRequestBridge();
    return;
  }

  throw new Error([
    'Usage:',
    '  plugforge-examples slack install-url',
    '  plugforge-examples slack exchange-code',
    '  plugforge-examples slack listen',
    '  plugforge-examples github listen',
  ].join('\n'));
}

function redactSlackToken(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  const copy = { ...(value as Record<string, unknown>) };
  if (typeof copy.access_token === 'string') copy.access_token = '[redacted]';
  if (copy.authed_user && typeof copy.authed_user === 'object') {
    copy.authed_user = redactSlackToken(copy.authed_user);
  }
  return copy;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
