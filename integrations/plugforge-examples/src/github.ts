import crypto from 'node:crypto';
import { ShipClient } from '@ship/sdk';
import { optionalNumberEnv, requiredEnv } from './env.js';
import { startWebhookServer } from './http.js';

export type GitHubPullRequestPayload = {
  action: string;
  repository: { full_name: string };
  pull_request: {
    html_url: string;
    number: number;
    title: string;
    body: string | null;
    head: { ref: string };
  };
};

type TipTapMark = {
  type: string;
  attrs?: Record<string, unknown>;
};

type TipTapNode = {
  type: string;
  content?: TipTapNode[];
  text?: string;
  marks?: TipTapMark[];
  attrs?: Record<string, unknown>;
};

type TipTapDoc = {
  type: 'doc';
  content: TipTapNode[];
};

export function verifyGitHubWebhookSignature(input: {
  secret: string;
  rawBody: Buffer | string;
  signatureHeader: string | string[] | undefined;
}): boolean {
  const header = Array.isArray(input.signatureHeader) ? input.signatureHeader[0] : input.signatureHeader;
  if (!header?.startsWith('sha256=')) return false;
  const actual = header.slice('sha256='.length);
  const expected = crypto.createHmac('sha256', input.secret).update(input.rawBody).digest('hex');
  const actualBuffer = Buffer.from(actual, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

export function extractShipIssueId(payload: GitHubPullRequestPayload): string | null {
  const haystack = [
    payload.pull_request.title,
    payload.pull_request.body ?? '',
    payload.pull_request.head.ref,
  ].join('\n');
  const match = haystack.match(
    /\bSHIP-ISSUE:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{8,})\b/,
  );
  return match?.[1] ?? null;
}

export async function createGitHubAppInstallationToken(input: {
  appId: string;
  privateKey: string;
  installationId: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const jwt = createGitHubAppJwt(input.appId, input.privateKey);
  const response = await fetchImpl(
    `https://api.github.com/app/installations/${encodeURIComponent(input.installationId)}/access_tokens`,
    {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${jwt}`,
        'x-github-api-version': '2022-11-28',
      },
    },
  );
  const body = await response.json() as { token?: string; message?: string };
  if (!response.ok || !body.token) {
    throw new Error(`GitHub installation token request failed: ${body.message ?? response.status}`);
  }
  return body.token;
}

export async function createGitHubIssueComment(input: {
  token: string;
  repository: string;
  issueNumber: number;
  body: string;
  fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const response = await fetchImpl(
    `https://api.github.com/repos/${input.repository}/issues/${input.issueNumber}/comments`,
    {
      method: 'POST',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${input.token}`,
        'content-type': 'application/json',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ body: input.body }),
    },
  );
  const body = await response.json() as { message?: string };
  if (!response.ok) {
    throw new Error(`GitHub PR comment failed: ${body.message ?? response.status}`);
  }
  return body;
}

export async function linkPullRequestToShipIssue(input: {
  client: ShipClient;
  payload: GitHubPullRequestPayload;
  githubToken?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ issueId: string; pullRequestUrl: string }> {
  const issueId = extractShipIssueId(input.payload);
  if (!issueId) {
    throw new Error('No SHIP-ISSUE:<id> marker found in pull request title, body, or branch');
  }

  const issue = await input.client.issues.get(issueId);
  const updatedContent = appendPullRequestLinkToIssueContent({
    content: issue.content,
    repository: input.payload.repository.full_name,
    number: input.payload.pull_request.number,
    url: input.payload.pull_request.html_url,
  });

  if (updatedContent !== issue.content) {
    await input.client.issues.update(issueId, {
      expected_updated_at: issue.updated_at,
      content: updatedContent,
    });
  }

  if (input.githubToken) {
    await createGitHubIssueComment({
      token: input.githubToken,
      repository: input.payload.repository.full_name,
      issueNumber: input.payload.pull_request.number,
      body: `Linked to Ship issue ${issueId}.`,
      fetchImpl: input.fetchImpl,
    });
  }

  return { issueId, pullRequestUrl: input.payload.pull_request.html_url };
}

export function appendPullRequestLinkToIssueContent(input: {
  content: unknown;
  repository: string;
  number: number;
  url: string;
}): unknown {
  if (!isTipTapDoc(input.content)) {
    throw new Error('Ship issue content is not a TipTap document; refusing to overwrite it with integration metadata');
  }

  if (hasLinkHref(input.content.content, input.url)) {
    return input.content;
  }

  return {
    ...input.content,
    content: [
      ...input.content.content,
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'GitHub PR: ' },
          {
            type: 'text',
            text: `${input.repository}#${input.number}`,
            marks: [
              {
                type: 'link',
                attrs: {
                  href: input.url,
                  target: '_blank',
                  rel: 'noopener noreferrer nofollow',
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

export async function runGitHubPullRequestBridge(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const client = new ShipClient({
    baseUrl: env.SHIP_BASE_URL ?? 'http://localhost:3000',
    token: requiredEnv('SHIP_TOKEN', env),
  });
  const port = optionalNumberEnv('PORT', 8788, env);
  const path = env.GITHUB_WEBHOOK_PATH ?? '/github/pull-request';
  const webhookSecret = requiredEnv('GITHUB_WEBHOOK_SECRET', env);

  await startWebhookServer({
    port,
    path,
    handler: async ({ headers, rawBody }) => {
      if (!verifyGitHubWebhookSignature({
        secret: webhookSecret,
        rawBody,
        signatureHeader: headers['x-hub-signature-256'],
      })) {
        return { status: 401, body: JSON.stringify({ ok: false, error: 'invalid_github_signature' }) };
      }

      if (headers['x-github-event'] !== 'pull_request') {
        return { status: 202, body: JSON.stringify({ ok: true, ignored: true }) };
      }

      const payload = JSON.parse(rawBody.toString('utf8')) as GitHubPullRequestPayload;
      const githubToken = await maybeCreateInstallationToken(env);
      const result = await linkPullRequestToShipIssue({ client, payload, githubToken });
      return { status: 202, body: JSON.stringify({ ok: true, ...result }) };
    },
  });

  console.log(JSON.stringify({
    integration: 'github',
    listening_on: `http://0.0.0.0:${port}${path}`,
    required_marker: 'SHIP-ISSUE:<ship_issue_id>',
  }));
}

function createGitHubAppJwt(appId: string, privateKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const payload = base64UrlJson({ iat: now - 60, exp: now + 540, iss: appId });
  const data = `${header}.${payload}`;
  const key = privateKey.replace(/\\n/g, '\n');
  const signature = crypto.createSign('RSA-SHA256').update(data).sign(key);
  return `${data}.${base64Url(signature)}`;
}

async function maybeCreateInstallationToken(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY || !env.GITHUB_INSTALLATION_ID) {
    return undefined;
  }
  return createGitHubAppInstallationToken({
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_APP_PRIVATE_KEY,
    installationId: env.GITHUB_INSTALLATION_ID,
  });
}

function base64UrlJson(value: unknown): string {
  return base64Url(Buffer.from(JSON.stringify(value), 'utf8'));
}

function base64Url(value: Buffer): string {
  return value.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function isTipTapDoc(value: unknown): value is TipTapDoc {
  if (!value || typeof value !== 'object') return false;
  const doc = value as { type?: unknown; content?: unknown };
  return doc.type === 'doc' && Array.isArray(doc.content);
}

function hasLinkHref(nodes: TipTapNode[], href: string): boolean {
  for (const node of nodes) {
    if (node.marks?.some((mark) => mark.type === 'link' && mark.attrs?.href === href)) {
      return true;
    }
    if (node.content && hasLinkHref(node.content, href)) {
      return true;
    }
  }
  return false;
}
