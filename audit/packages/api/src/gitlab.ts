export interface AuditRunLauncher {
  getConfig(): AuditRunLauncherConfig;
  listCommits(options?: ListCommitsOptions): Promise<GitLabCommitSummary[]>;
  triggerRun(input: TriggerAuditRunInput): Promise<TriggeredAuditRun>;
}

export interface AuditRunLauncherConfig {
  enabled: boolean;
  provider: 'gitlab';
  pipelineRef: string | null;
  defaultTargetRef: string | null;
  defaultSuites: string;
  defaultPhase: string;
  disabledReason?: string;
}

export interface ListCommitsOptions {
  ref?: string;
  limit?: number;
}

export interface GitLabCommitSummary {
  id: string;
  short_id: string;
  title: string;
  author_name: string;
  committed_date: string;
  web_url: string | null;
}

export interface TriggerAuditRunInput {
  targetRef?: string;
  suites?: string;
  phase?: string;
  allowIncomplete?: boolean;
}

export interface TriggeredAuditRun {
  pipelineId: number;
  pipelineIid: number | null;
  status: string;
  webUrl: string;
  pipelineRef: string;
  targetRef: string;
  targetSha: string;
  suites: string;
  phase: string;
  allowIncomplete: boolean;
}

interface GitLabLauncherConfig {
  apiUrl: string;
  projectId: string;
  token: string;
  pipelineRef: string;
  defaultTargetRef: string;
  defaultSuites: string;
  defaultPhase: string;
  contractVersion: string;
  publishViewer?: string;
}

interface GitLabCommitResponse {
  id: string;
  short_id?: string;
  title?: string;
  author_name?: string;
  committed_date?: string;
  web_url?: string;
}

interface GitLabPipelineResponse {
  id: number;
  iid?: number;
  status?: string;
  web_url?: string;
  ref?: string;
  sha?: string;
}

export class AuditRunLauncherError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export function createAuditRunLauncherFromEnv(env: NodeJS.ProcessEnv = process.env): AuditRunLauncher {
  const apiUrl = env.AUDIT_GITLAB_API_URL ?? env.GITLAB_API_URL ?? 'https://gitlab.com/api/v4';
  const projectId = env.AUDIT_GITLAB_PROJECT_ID ?? env.CI_PROJECT_ID ?? '';
  const token = env.AUDIT_GITLAB_TOKEN ?? '';
  const pipelineRef = env.AUDIT_GITLAB_PIPELINE_REF ?? env.AUDIT_GITLAB_REF ?? env.CI_DEFAULT_BRANCH ?? 'main';
  const defaultTargetRef = env.AUDIT_GITLAB_DEFAULT_REF ?? pipelineRef;
  const defaultSuites = env.AUDIT_DEFAULT_SUITES ?? env.AUDIT_SUITES ?? 'all';
  const defaultPhase = env.AUDIT_DEFAULT_PHASE ?? env.AUDIT_PHASE ?? 'baseline';
  const contractVersion = env.AUDIT_CONTRACT_VERSION ?? '1.0.0';

  if (!projectId) {
    return new DisabledAuditRunLauncher('AUDIT_GITLAB_PROJECT_ID is not configured.', {
      pipelineRef,
      defaultTargetRef,
      defaultSuites,
      defaultPhase,
    });
  }

  if (!token) {
    return new DisabledAuditRunLauncher('AUDIT_GITLAB_TOKEN is not configured.', {
      pipelineRef,
      defaultTargetRef,
      defaultSuites,
      defaultPhase,
    });
  }

  return new GitLabAuditRunLauncher({
    apiUrl,
    projectId,
    token,
    pipelineRef,
    defaultTargetRef,
    defaultSuites,
    defaultPhase,
    contractVersion,
    publishViewer: env.AUDIT_VIEWER_PUBLISH,
  });
}

class DisabledAuditRunLauncher implements AuditRunLauncher {
  constructor(
    private readonly reason: string,
    private readonly defaults: Pick<AuditRunLauncherConfig, 'pipelineRef' | 'defaultTargetRef' | 'defaultSuites' | 'defaultPhase'>,
  ) {}

  getConfig(): AuditRunLauncherConfig {
    return {
      enabled: false,
      provider: 'gitlab',
      disabledReason: this.reason,
      ...this.defaults,
    };
  }

  async listCommits(): Promise<GitLabCommitSummary[]> {
    throw new AuditRunLauncherError(this.reason, 503, 'launcher_not_configured');
  }

  async triggerRun(): Promise<TriggeredAuditRun> {
    throw new AuditRunLauncherError(this.reason, 503, 'launcher_not_configured');
  }
}

class GitLabAuditRunLauncher implements AuditRunLauncher {
  private readonly apiUrl: string;
  private readonly projectPath: string;

  constructor(private readonly config: GitLabLauncherConfig) {
    this.apiUrl = config.apiUrl.replace(/\/$/, '');
    this.projectPath = encodeURIComponent(config.projectId);
  }

  getConfig(): AuditRunLauncherConfig {
    return {
      enabled: true,
      provider: 'gitlab',
      pipelineRef: this.config.pipelineRef,
      defaultTargetRef: this.config.defaultTargetRef,
      defaultSuites: this.config.defaultSuites,
      defaultPhase: this.config.defaultPhase,
    };
  }

  async listCommits(options: ListCommitsOptions = {}): Promise<GitLabCommitSummary[]> {
    const ref = validateRef(options.ref ?? this.config.defaultTargetRef, 'ref');
    const limit = clampInteger(options.limit ?? 20, 1, 50);
    const params = new URLSearchParams({
      ref_name: ref,
      per_page: String(limit),
    });
    const commits = await this.gitlabRequest<GitLabCommitResponse[]>(
      `/projects/${this.projectPath}/repository/commits?${params.toString()}`,
    );

    return commits.map((commit) => normalizeCommit(commit));
  }

  async triggerRun(input: TriggerAuditRunInput): Promise<TriggeredAuditRun> {
    const targetRef = validateRef(input.targetRef ?? this.config.defaultTargetRef, 'targetRef');
    const suites = validateSuites(input.suites ?? this.config.defaultSuites);
    const phase = validateSlug(input.phase ?? this.config.defaultPhase, 'phase');
    const targetCommit = await this.resolveCommit(targetRef);
    const params = new URLSearchParams({ ref: this.config.pipelineRef });

    const variables = [
      ['AUDIT_RUN_REQUESTED', 'true'],
      ['AUDIT_TARGET_REF', targetCommit.id],
      ['AUDIT_TARGET_LABEL', targetRef],
      ['AUDIT_SUITES', suites],
      ['AUDIT_PHASE', phase],
      ['AUDIT_CONTRACT_VERSION', this.config.contractVersion],
    ];
    if (this.config.publishViewer) {
      variables.push(['AUDIT_VIEWER_PUBLISH', this.config.publishViewer]);
    }
    if (input.allowIncomplete) {
      variables.push(['AUDIT_ALLOW_INCOMPLETE', '1']);
    }

    const pipeline = await this.gitlabRequest<GitLabPipelineResponse>(
      `/projects/${this.projectPath}/pipeline?${params.toString()}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          variables: variables.map(([key, value]) => ({ key, value })),
        }),
      },
    );

    return {
      pipelineId: pipeline.id,
      pipelineIid: pipeline.iid ?? null,
      status: pipeline.status ?? 'created',
      webUrl: pipeline.web_url ?? '',
      pipelineRef: pipeline.ref ?? this.config.pipelineRef,
      targetRef,
      targetSha: targetCommit.id,
      suites,
      phase,
      allowIncomplete: input.allowIncomplete === true,
    };
  }

  private async resolveCommit(ref: string): Promise<GitLabCommitSummary> {
    const commit = await this.gitlabRequest<GitLabCommitResponse>(
      `/projects/${this.projectPath}/repository/commits/${encodeURIComponent(ref)}`,
    );
    return normalizeCommit(commit);
  }

  private async gitlabRequest<T>(pathname: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.apiUrl}${pathname}`, {
      ...init,
      headers: {
        'PRIVATE-TOKEN': this.config.token,
        ...(init.headers ?? {}),
      },
    });

    if (!response.ok) {
      const body = await response.text();
      throw new AuditRunLauncherError(
        body || `GitLab API returned HTTP ${response.status}`,
        response.status >= 400 && response.status < 500 ? 400 : 502,
        'gitlab_api_error',
      );
    }

    return response.json() as Promise<T>;
  }
}

function normalizeCommit(commit: GitLabCommitResponse): GitLabCommitSummary {
  return {
    id: commit.id,
    short_id: commit.short_id ?? commit.id.slice(0, 8),
    title: commit.title ?? commit.id,
    author_name: commit.author_name ?? 'Unknown',
    committed_date: commit.committed_date ?? '',
    web_url: commit.web_url ?? null,
  };
}

function validateRef(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new AuditRunLauncherError(`${field} is required.`, 400, 'invalid_ref');
  }
  if (trimmed.length > 200 || !/^[A-Za-z0-9._/@:-]+$/.test(trimmed)) {
    throw new AuditRunLauncherError(`${field} must be a commit SHA, branch, or tag without whitespace.`, 400, 'invalid_ref');
  }
  return trimmed;
}

function validateSuites(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return 'all';
  const allowed = new Set([
    'all',
    'core',
    '1-8',
    'categories-1-8',
    '1-7',
    'categories-1-7',
    'static',
    'bundle',
    'seed',
    'api',
    'database',
    'tests',
    'runtime',
    'accessibility',
    'security',
  ]);
  const suites = trimmed.split(',').map((suite) => suite.trim()).filter(Boolean);
  if (suites.length === 0 || suites.some((suite) => !allowed.has(suite))) {
    throw new AuditRunLauncherError('suites contains an unknown audit suite.', 400, 'invalid_suites');
  }
  return [...new Set(suites)].join(',');
}

function validateSlug(value: string, field: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    throw new AuditRunLauncherError(`${field} must be a short slug.`, 400, 'invalid_slug');
  }
  return trimmed;
}

function clampInteger(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(Math.trunc(value), min), max);
}
