import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  appendPullRequestLinkToIssueContent,
  extractShipIssueId,
  linkPullRequestToShipIssue,
  verifyGitHubWebhookSignature,
  type GitHubPullRequestPayload,
} from '../github.js';

describe('GitHub Plugforge example', () => {
  const payload: GitHubPullRequestPayload = {
    action: 'opened',
    repository: { full_name: 'acme/widgets' },
    pull_request: {
      html_url: 'https://github.com/acme/widgets/pull/42',
      number: 42,
      title: 'Fix widget flow',
      body: 'Implements SHIP-ISSUE:123e4567-e89b-12d3-a456-426614174000',
      head: { ref: 'feature/widget-flow' },
    },
  };

  it('verifies GitHub webhook HMAC signatures', () => {
    const rawBody = Buffer.from(JSON.stringify(payload));
    const signature = crypto.createHmac('sha256', 'webhook-secret').update(rawBody).digest('hex');

    expect(verifyGitHubWebhookSignature({
      secret: 'webhook-secret',
      rawBody,
      signatureHeader: `sha256=${signature}`,
    })).toBe(true);

    expect(verifyGitHubWebhookSignature({
      secret: 'webhook-secret',
      rawBody,
      signatureHeader: `sha256=${'0'.repeat(64)}`,
    })).toBe(false);
  });

  it('extracts the Ship issue marker from pull request metadata', () => {
    expect(extractShipIssueId(payload)).toBe('123e4567-e89b-12d3-a456-426614174000');
    expect(extractShipIssueId({
      ...payload,
      pull_request: {
        ...payload.pull_request,
        body: null,
        head: { ref: 'SHIP-ISSUE:abcdef12-feature' },
      },
    })).toBe('abcdef12');
  });

  it('links a GitHub PR to a Ship issue through the public SDK client surface', async () => {
    const existingContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Existing issue details' }],
        },
      ],
    };
    const get = vi.fn(async () => ({
      id: '123e4567-e89b-12d3-a456-426614174000',
      content: existingContent,
      updated_at: '2026-06-04T12:00:00.000Z',
    }));
    const update = vi.fn(async () => ({}));
    const client = { issues: { get, update } };

    await expect(linkPullRequestToShipIssue({
      client: client as never,
      payload,
    })).resolves.toEqual({
      issueId: '123e4567-e89b-12d3-a456-426614174000',
      pullRequestUrl: 'https://github.com/acme/widgets/pull/42',
    });

    expect(get).toHaveBeenCalledWith('123e4567-e89b-12d3-a456-426614174000');
    expect(update).toHaveBeenCalledWith('123e4567-e89b-12d3-a456-426614174000', {
      expected_updated_at: '2026-06-04T12:00:00.000Z',
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'Existing issue details' }],
          },
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'GitHub PR: ' },
              {
                type: 'text',
                text: 'acme/widgets#42',
                marks: [
                  {
                    type: 'link',
                    attrs: {
                      href: 'https://github.com/acme/widgets/pull/42',
                      target: '_blank',
                      rel: 'noopener noreferrer nofollow',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    });
  });

  it('does not rewrite issue content when the pull request link is already present', async () => {
    const content = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'acme/widgets#42',
              marks: [{ type: 'link', attrs: { href: 'https://github.com/acme/widgets/pull/42' } }],
            },
          ],
        },
      ],
    };

    expect(appendPullRequestLinkToIssueContent({
      content,
      repository: 'acme/widgets',
      number: 42,
      url: 'https://github.com/acme/widgets/pull/42',
    })).toBe(content);
  });

  it('refuses to replace non-TipTap issue content with GitHub metadata', () => {
    expect(() => appendPullRequestLinkToIssueContent({
      content: { previous: true },
      repository: 'acme/widgets',
      number: 42,
      url: 'https://github.com/acme/widgets/pull/42',
    })).toThrow('Ship issue content is not a TipTap document');
  });
});
