import fsp from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {
  ArtifactRecord,
  Metric,
  NormalizedAuditRun,
  RequirementRow,
  SuiteResult,
} from '@ship/audit-schema';

const { Pool } = pg;

export interface AuditRepository {
  listRuns(): Promise<RunSummary[]>;
  getRun(runId: string): Promise<RunDetail | null>;
  compareRuns(baselineRunId: string, candidateRunId: string): Promise<RunComparison>;
}

export interface RunSummary {
  run_id: string;
  phase: string;
  suite: string;
  category: string;
  status: string;
  created_at: string;
  git_sha: string | null;
  branch: string | null;
  audit_contract_hash: string | null;
  llm_status: string;
  pins: string[];
}

export interface RunDetail extends RunSummary {
  manifest: Record<string, unknown>;
  suites: SuiteResult[];
  metrics: Metric[];
  artifacts: ArtifactRecord[];
  requirement_rows: RequirementRow[];
  comparability: unknown;
  findings: unknown[];
  severity_rankings: unknown[];
}

export interface RunComparison {
  baseline_run_id: string;
  candidate_run_id: string;
  overall_status: 'all_comparable' | 'partially_comparable' | 'none_comparable';
  suites: Array<{
    suite: string;
    status: 'comparable' | 'not_comparable';
    differences: Array<{
      field: string;
      baseline_value: unknown;
      candidate_value: unknown;
      reason: string;
    }>;
  }>;
}

export function createRepository(config: {
  databaseUrl?: string;
  localIndexDir: string;
}): AuditRepository {
  if (config.databaseUrl) {
    return new PgAuditRepository(config.databaseUrl);
  }
  return new LocalAuditRepository(config.localIndexDir);
}

class PgAuditRepository implements AuditRepository {
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: pgSslConfig(),
    });
  }

  async listRuns(): Promise<RunSummary[]> {
    const result = await this.pool.query<RunSummary & { pins: string[] | null }>(`
      SELECT
        r.run_id,
        r.phase,
        r.suite,
        r.category,
        r.status,
        r.created_at::text,
        r.git_sha,
        r.branch,
        r.audit_contract_hash,
        r.llm_status,
        COALESCE(array_agg(p.pin_type) FILTER (WHERE p.pin_type IS NOT NULL), ARRAY[]::TEXT[]) AS pins
      FROM audit_runs r
      LEFT JOIN audit_pinned_runs p ON p.run_id = r.run_id
      GROUP BY r.run_id
      ORDER BY r.created_at DESC
      LIMIT 200
    `);
    return result.rows.map((row) => ({ ...row, pins: row.pins ?? [] }));
  }

  async getRun(runId: string): Promise<RunDetail | null> {
    const runResult = await this.pool.query<RunSummary & { manifest: Record<string, unknown>; pins: string[] | null }>(`
      SELECT
        r.run_id,
        r.phase,
        r.suite,
        r.category,
        r.status,
        r.created_at::text,
        r.git_sha,
        r.branch,
        r.audit_contract_hash,
        r.llm_status,
        r.manifest,
        COALESCE(array_agg(p.pin_type) FILTER (WHERE p.pin_type IS NOT NULL), ARRAY[]::TEXT[]) AS pins
      FROM audit_runs r
      LEFT JOIN audit_pinned_runs p ON p.run_id = r.run_id
      WHERE r.run_id = $1
      GROUP BY r.run_id
    `, [runId]);
    const run = runResult.rows[0];
    if (!run) return null;

    const [suites, metrics, artifacts, requirementRows, comparability, findings, severityRankings] = await Promise.all([
      this.pool.query<SuiteResult>('SELECT * FROM audit_suites WHERE run_id = $1 ORDER BY suite', [runId]),
      this.pool.query<Metric>(`
        SELECT
          metric_id AS id,
          run_id,
          suite,
          category,
          label,
          unit,
          value,
          dimensions,
          artifact_refs
        FROM audit_metrics
        WHERE run_id = $1
        ORDER BY category, metric_id
      `, [runId]),
      this.pool.query<ArtifactRecord>('SELECT * FROM audit_artifacts WHERE run_id = $1 ORDER BY retention_class, path', [runId]),
      this.pool.query<RequirementRow>('SELECT * FROM audit_requirement_rows WHERE run_id = $1 ORDER BY category, field', [runId]),
      this.pool.query<{ report: unknown }>('SELECT report FROM audit_comparability WHERE run_id = $1', [runId]),
      this.pool.query('SELECT * FROM audit_llm_findings WHERE run_id = $1 ORDER BY rank, finding_id', [runId]),
      this.pool.query('SELECT * FROM audit_llm_severity_rankings WHERE run_id = $1 ORDER BY rank, finding_id', [runId]),
    ]);

    return {
      ...run,
      pins: run.pins ?? [],
      suites: suites.rows,
      metrics: metrics.rows,
      artifacts: artifacts.rows,
      requirement_rows: requirementRows.rows,
      comparability: comparability.rows[0]?.report ?? null,
      findings: findings.rows,
      severity_rankings: severityRankings.rows,
    };
  }

  async compareRuns(baselineRunId: string, candidateRunId: string): Promise<RunComparison> {
    const [baseline, candidate] = await Promise.all([
      this.getRun(baselineRunId),
      this.getRun(candidateRunId),
    ]);
    if (!baseline || !candidate) {
      throw new Error('Both baseline and candidate runs must exist before comparison.');
    }
    return compareRunDetails(baseline, candidate);
  }
}

function pgSslConfig(): pg.PoolConfig['ssl'] {
  const mode = (process.env.AUDIT_INDEX_DATABASE_SSL ?? process.env.PGSSLMODE ?? '').toLowerCase();
  if (['1', 'true', 'require', 'prefer', 'verify-ca', 'verify-full'].includes(mode)) {
    return { rejectUnauthorized: false };
  }
  if (['0', 'false', 'disable'].includes(mode)) {
    return false;
  }
  return process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;
}

class LocalAuditRepository implements AuditRepository {
  constructor(private readonly localIndexDir: string) {}

  async listRuns(): Promise<RunSummary[]> {
    const indexPath = path.join(this.localIndexDir, 'index.json');
    try {
      const raw = JSON.parse(await fsp.readFile(indexPath, 'utf8')) as { runs?: RunSummary[] };
      return (raw.runs ?? []).map((run) => ({ ...run, pins: run.pins ?? [] }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async getRun(runId: string): Promise<RunDetail | null> {
    const runPath = path.join(this.localIndexDir, 'runs', `${runId}.json`);
    try {
      const normalized = JSON.parse(await fsp.readFile(runPath, 'utf8')) as NormalizedAuditRun;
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
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async compareRuns(baselineRunId: string, candidateRunId: string): Promise<RunComparison> {
    const [baseline, candidate] = await Promise.all([
      this.getRun(baselineRunId),
      this.getRun(candidateRunId),
    ]);
    if (!baseline || !candidate) {
      throw new Error('Both baseline and candidate runs must exist before comparison.');
    }
    return compareRunDetails(baseline, candidate);
  }
}

function compareRunDetails(baseline: RunDetail, candidate: RunDetail): RunComparison {
  const suiteNames = Array.from(new Set([
    ...baseline.suites.map((suite) => suite.suite),
    ...candidate.suites.map((suite) => suite.suite),
  ])).sort();
  const suites = suiteNames.map((suite) => {
    const differences = compareFields(
      comparableFieldsForSuite(suite),
      baseline.manifest,
      candidate.manifest
    );
    return {
      suite,
      status: differences.length === 0 ? 'comparable' as const : 'not_comparable' as const,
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
  return JSON.stringify(sortKeys(value ?? null));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, sortKeys(nested)])
  );
}
