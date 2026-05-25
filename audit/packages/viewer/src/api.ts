import {
  AuditRunLauncherConfig,
  GitLabCommitSummary,
  RunComparison,
  RunDetail,
  RunSummary,
  TriggerAuditRunRequest,
  TriggeredAuditRun,
} from './types';

const apiBaseUrl = (import.meta.env.VITE_AUDIT_API_URL ?? 'http://localhost:4178').replace(/\/$/, '');
const staticDataUrl = import.meta.env.VITE_AUDIT_STATIC_DATA_URL
  ? String(import.meta.env.VITE_AUDIT_STATIC_DATA_URL).replace(/\/$/, '')
  : null;

export async function fetchRuns(): Promise<RunSummary[]> {
  if (staticDataUrl) {
    const data = await requestStatic<{ runs: RunSummary[] }>('/index.json');
    return data.runs.map((run) => ({ ...run, pins: run.pins ?? [] }));
  }

  const data = await request<{ runs: RunSummary[] }>('/runs');
  return data.runs;
}

export function fetchRun(runId: string): Promise<RunDetail> {
  if (staticDataUrl) {
    return fetchStaticRun(runId);
  }

  return request<RunDetail>(`/runs/${encodeURIComponent(runId)}`);
}

export async function fetchComparison(baseline: string, candidate: string): Promise<RunComparison> {
  if (staticDataUrl) {
    const [baselineRun, candidateRun] = await Promise.all([
      fetchStaticRun(baseline),
      fetchStaticRun(candidate),
    ]);
    return compareRunDetails(baselineRun, candidateRun);
  }

  const params = new URLSearchParams({ baseline, candidate });
  return request<RunComparison>(`/compare?${params.toString()}`);
}

export function fetchRunLauncherConfig(): Promise<AuditRunLauncherConfig> {
  return request<AuditRunLauncherConfig>('/run-launcher');
}

export async function fetchLauncherCommits(ref?: string): Promise<GitLabCommitSummary[]> {
  const params = new URLSearchParams();
  if (ref) params.set('ref', ref);
  params.set('limit', '20');
  const data = await request<{ commits: GitLabCommitSummary[] }>(`/run-launcher/commits?${params.toString()}`);
  return data.commits;
}

export async function triggerAuditRun(input: TriggerAuditRunRequest): Promise<TriggeredAuditRun> {
  const data = await request<{ run: TriggeredAuditRun }>('/runs', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return data.run;
}

async function request<T>(pathname: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${apiBaseUrl}${pathname}`, {
    ...options,
    headers: {
      ...headers,
      ...(options.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(responseErrorMessage(body, response.status, 'Audit API'));
  }
  return response.json() as Promise<T>;
}

async function requestStatic<T>(pathname: string): Promise<T> {
  const response = await fetch(`${staticDataUrl}${pathname}`);
  if (!response.ok) {
    const body = await response.text();
    throw new Error(responseErrorMessage(body, response.status, 'Static audit data'));
  }
  return response.json() as Promise<T>;
}

function responseErrorMessage(body: string, status: number, source: string): string {
  const trimmed = body.trim();
  if (!trimmed) return `${source} returned HTTP ${status}`;

  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; error?: unknown };
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message;
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error;
  } catch {
    // Fall through to the raw response text.
  }

  return trimmed;
}

async function fetchStaticRun(runId: string): Promise<RunDetail> {
  const normalized = await requestStatic<NormalizedAuditRun>(`/runs/${encodeURIComponent(runId)}.json`);
  return {
    run_id: normalized.run.run_id,
    phase: normalized.run.phase,
    suite: normalized.run.suite,
    category: normalized.run.category,
    status: normalized.run.status,
    created_at: normalized.run.created_at,
    git_sha: normalized.run.git_sha ?? null,
    branch: normalized.run.branch ?? null,
    audit_contract_hash: normalized.run.audit_contract_hash ?? null,
    llm_status: normalized.run.llm_status,
    pins: [],
    manifest: normalized.run.manifest,
    suites: normalized.suites,
    metrics: normalized.metrics,
    artifacts: normalized.artifacts,
    requirement_rows: normalized.requirement_rows,
    comparability: normalized.comparability,
    findings: normalized.findings,
    severity_rankings: normalized.severity_rankings,
  };
}

function compareRunDetails(baseline: RunDetail, candidate: RunDetail): RunComparison {
  const suiteNames = Array.from(new Set([
    ...baseline.suites.map((suite) => suite.suite),
    ...candidate.suites.map((suite) => suite.suite),
  ])).sort();
  const suites = suiteNames.map((suite) => {
    const differences = compareFields(comparableFieldsForSuite(suite), baseline.manifest, candidate.manifest);
    return {
      suite,
      status: differences.length === 0 ? 'comparable' : 'not_comparable',
      differences,
    };
  });
  const comparableCount = suites.filter((suite) => suite.status === 'comparable').length;
  const overallStatus = comparableCount === suites.length
    ? 'all_comparable'
    : comparableCount > 0
      ? 'partially_comparable'
      : 'none_comparable';
  return {
    baseline_run_id: baseline.run_id,
    candidate_run_id: candidate.run_id,
    overall_status: overallStatus,
    suites,
  };
}

function compareFields(fields: string[], baselineManifest: Record<string, unknown>, candidateManifest: Record<string, unknown>) {
  return fields.flatMap((field) => {
    const baselineValue = comparableValue(baselineManifest, field);
    const candidateValue = comparableValue(candidateManifest, field);
    if (stableJson(baselineValue) === stableJson(candidateValue)) return [];
    return [{
      field,
      baseline_value: baselineValue,
      candidate_value: candidateValue,
      reason: `${field} differs`,
    }];
  });
}

function comparableFieldsForSuite(suite: string): string[] {
  return [
    'audit_contract_hash',
    'audit_harness_git_sha',
    ...({
      static: ['source_roots', 'source_scopes', 'typescript_projects', 'excluded_paths'],
      bundle: ['lockfile_hash', 'skip_build', 'build_commands'],
      api: ['api_base_url', 'selected_endpoints', 'benchmark_settings'],
      database: ['selected_routes', 'migration_hash', 'database_target'],
      seed: ['seed_dataset', 'migration_hash', 'database_target'],
      tests: [
        'lockfile_hash',
        'test_database_target',
        'repeated_runs_per_suite',
        'coverage_scope',
        'test_command_matrix_hash',
        'test_config_hash',
        'e2e_config_hash',
        'critical_flow_map_hash',
        'playwright_workers',
        'playwright_retries',
        'e2e_included',
      ],
      runtime: ['web_base_url', 'api_base_url', 'selected_routes'],
      accessibility: [
        'web_base_url',
        'api_base_url',
        'selected_routes',
        'selected_route_templates',
        'resolved_route_parameters',
        'accessibility_sample_hash',
        'accessibility_run_settings',
      ],
      security: ['api_base_url', 'lockfile_hash', 'authenticated_probe_user_present', 'member_probe_user_present'],
    }[suite] ?? []),
  ];
}

function comparableValue(manifest: Record<string, unknown>, field: string): unknown {
  const runContext = typeof manifest.run_context === 'object' && manifest.run_context !== null
    ? manifest.run_context as Record<string, unknown>
    : {};
  if (field in runContext) return runContext[field];
  if (field in manifest) return manifest[field];
  const environment = typeof manifest.environment === 'object' && manifest.environment !== null
    ? manifest.environment as Record<string, unknown>
    : {};
  if (field === 'api_base_url') return environment.api_base_url ?? null;
  if (field === 'web_base_url') return environment.web_base_url ?? null;
  return null;
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortJson(nested)])
  );
}

interface NormalizedAuditRun {
  run: RunSummary & {
    manifest: Record<string, unknown>;
  };
  suites: RunDetail['suites'];
  metrics: RunDetail['metrics'];
  artifacts: RunDetail['artifacts'];
  requirement_rows: RunDetail['requirement_rows'];
  comparability: RunDetail['comparability'];
  findings: RunDetail['findings'];
  severity_rankings: RunDetail['severity_rankings'];
}
