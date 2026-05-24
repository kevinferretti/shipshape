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

export interface Metric {
  id: string;
  category: string;
  label: string;
  unit?: string | null;
  value: unknown;
}

export interface RequirementRow {
  category: string;
  field: string;
  status: 'complete' | 'incomplete';
  value?: unknown;
  missing_reason?: string | null;
}

export interface Artifact {
  path: string;
  retention_class: string;
  redaction_status: string;
  size_bytes?: number | null;
  s3_uri?: string | null;
  local_path?: string | null;
}

export interface SuiteResult {
  suite: string;
  category: string;
  status: string;
  metric_count: number;
  artifact_count: number;
  methodology_artifact_ref?: string | null;
  evidence_pack_ref?: string | null;
  incomplete_reasons: string[];
}

export interface Finding {
  finding_id?: string;
  id?: string;
  title: string;
  severity: string;
  rank: number;
  summary: string;
  recommendation: string;
}

export interface RunDetail extends RunSummary {
  manifest: Record<string, unknown>;
  suites: SuiteResult[];
  metrics: Metric[];
  artifacts: Artifact[];
  requirement_rows: RequirementRow[];
  comparability: unknown;
  findings: Finding[];
  severity_rankings: unknown[];
}

export interface RunComparison {
  baseline_run_id: string;
  candidate_run_id: string;
  overall_status: string;
  suites: Array<{
    suite: string;
    status: string;
    differences: Array<{
      field: string;
      baseline_value: unknown;
      candidate_value: unknown;
      reason: string;
    }>;
  }>;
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

export interface GitLabCommitSummary {
  id: string;
  short_id: string;
  title: string;
  author_name: string;
  committed_date: string;
  web_url: string | null;
}

export interface TriggerAuditRunRequest {
  targetRef: string;
  suites: string;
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
