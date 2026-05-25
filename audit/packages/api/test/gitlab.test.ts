import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuditRunLauncherFromEnv } from '../src/gitlab';

const env = {
  AUDIT_GITLAB_API_URL: 'https://gitlab.example/api/v4',
  AUDIT_GITLAB_PROJECT_ID: 'group/project',
  AUDIT_GITLAB_TOKEN: 'test-token',
  AUDIT_GITLAB_PIPELINE_REF: 'main',
  AUDIT_GITLAB_DEFAULT_REF: 'main',
  AUDIT_DEFAULT_SUITES: 'all',
  AUDIT_DEFAULT_PHASE: 'baseline',
  AUDIT_CONTRACT_VERSION: '1.0.0',
};

const commit = {
  id: 'b'.repeat(40),
  short_id: 'bbbbbbbb',
  title: 'Audit branch work',
  author_name: 'Codex',
  committed_date: '2026-05-24T00:00:00.000Z',
  web_url: 'https://gitlab.example/group/project/-/commit/bbbbbbbb',
};

describe('GitLab audit run launcher', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves branch refs with slashes before creating the pipeline', async () => {
    const requests = stubFetch([
      jsonResponse({ message: '404 Commit Not Found' }, 404),
      jsonResponse({ name: 'codex/audit-platform-implementation', commit }),
      jsonResponse({
        id: 123,
        iid: 45,
        status: 'created',
        web_url: 'https://gitlab.example/group/project/-/pipelines/123',
        ref: 'main',
      }, 201),
    ]);

    const launcher = createAuditRunLauncherFromEnv(env);
    const run = await launcher.triggerRun({
      targetRef: 'codex/audit-platform-implementation',
      suites: 'all',
    });

    expect(requests.map((request) => request.url)).toEqual([
      'https://gitlab.example/api/v4/projects/group%2Fproject/repository/commits/codex%2Faudit-platform-implementation',
      'https://gitlab.example/api/v4/projects/group%2Fproject/repository/branches/codex%2Faudit-platform-implementation',
      'https://gitlab.example/api/v4/projects/group%2Fproject/pipeline?ref=main',
    ]);
    expect(run.targetRef).toBe('codex/audit-platform-implementation');
    expect(run.targetSha).toBe(commit.id);

    const pipelineBody = JSON.parse(String(requests[2]?.init?.body)) as {
      variables: Array<{ key: string; value: string }>;
    };
    expect(pipelineBody.variables).toContainEqual({ key: 'AUDIT_TARGET_REF', value: commit.id });
    expect(pipelineBody.variables).toContainEqual({
      key: 'AUDIT_TARGET_LABEL',
      value: 'codex/audit-platform-implementation',
    });
  });

  it('resolves tag refs when direct commit and branch lookup miss', async () => {
    const requests = stubFetch([
      jsonResponse({ message: '404 Commit Not Found' }, 404),
      jsonResponse({ message: '404 Branch Not Found' }, 404),
      jsonResponse({ name: 'release/2026-05-24', commit }),
      jsonResponse({
        id: 124,
        status: 'created',
        web_url: 'https://gitlab.example/group/project/-/pipelines/124',
        ref: 'main',
      }, 201),
    ]);

    const launcher = createAuditRunLauncherFromEnv(env);
    const run = await launcher.triggerRun({ targetRef: 'release/2026-05-24' });

    expect(requests[2]?.url).toBe(
      'https://gitlab.example/api/v4/projects/group%2Fproject/repository/tags/release%2F2026-05-24',
    );
    expect(run.targetSha).toBe(commit.id);
  });

  it('does not hide non-404 GitLab failures behind fallback lookups', async () => {
    const requests = stubFetch([
      jsonResponse({ message: '401 Unauthorized' }, 401),
    ]);

    const launcher = createAuditRunLauncherFromEnv(env);

    await expect(launcher.triggerRun({ targetRef: 'codex/audit-platform-implementation' }))
      .rejects
      .toThrow('401 Unauthorized');
    expect(requests).toHaveLength(1);
  });
});

function stubFetch(responses: Response[]): Array<{ url: string; init?: RequestInit }> {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const response = responses.shift();
    if (!response) throw new Error(`Unexpected fetch request: ${String(input)}`);
    return response;
  }));
  return requests;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
