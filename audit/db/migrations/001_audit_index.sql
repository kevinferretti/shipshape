CREATE TABLE IF NOT EXISTS audit_runs (
  run_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed', 'incomplete', 'failed', 'canceled')),
  created_at TIMESTAMPTZ NOT NULL,
  git_sha TEXT,
  branch TEXT,
  audit_contract_version TEXT,
  audit_contract_hash TEXT,
  llm_status TEXT NOT NULL CHECK (llm_status IN ('pending', 'running', 'completed', 'failed', 'not_configured')),
  manifest JSONB NOT NULL,
  inserted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS audit_suites (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  status TEXT NOT NULL,
  manifest_excerpt JSONB NOT NULL DEFAULT '{}'::jsonb,
  metric_count INTEGER NOT NULL DEFAULT 0,
  artifact_count INTEGER NOT NULL DEFAULT 0,
  methodology_artifact_ref TEXT,
  evidence_pack_ref TEXT,
  incomplete_reasons TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  PRIMARY KEY (run_id, suite)
);

CREATE TABLE IF NOT EXISTS audit_metrics (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  metric_id TEXT NOT NULL,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  label TEXT NOT NULL,
  unit TEXT,
  value JSONB NOT NULL,
  dimensions JSONB NOT NULL DEFAULT '{}'::jsonb,
  artifact_refs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  PRIMARY KEY (run_id, metric_id)
);

CREATE TABLE IF NOT EXISTS audit_artifacts (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  suite TEXT NOT NULL,
  category TEXT,
  sha256 TEXT,
  size_bytes BIGINT,
  retention_class TEXT NOT NULL,
  suite_owner TEXT,
  redaction_status TEXT NOT NULL,
  local_path TEXT,
  object_key TEXT,
  s3_uri TEXT,
  content_type TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id, path)
);

CREATE TABLE IF NOT EXISTS audit_requirement_rows (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  field TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('complete', 'incomplete')),
  value JSONB,
  missing_reason TEXT,
  PRIMARY KEY (run_id, category, field)
);

CREATE TABLE IF NOT EXISTS audit_comparability (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  suite TEXT NOT NULL,
  status TEXT NOT NULL,
  report JSONB NOT NULL,
  PRIMARY KEY (run_id, suite)
);

CREATE TABLE IF NOT EXISTS audit_evidence_packs (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  evidence_pack_id TEXT NOT NULL,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL,
  methodology_ref TEXT,
  metric_refs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  artifact_refs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  evidence JSONB NOT NULL,
  PRIMARY KEY (run_id, evidence_pack_id)
);

CREATE TABLE IF NOT EXISTS audit_llm_findings (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  finding_id TEXT NOT NULL,
  suite TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  rank INTEGER NOT NULL,
  evidence_refs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  metric_refs TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  recommendation TEXT NOT NULL,
  llm_model TEXT,
  llm_prompt_hash TEXT,
  generated_at TIMESTAMPTZ NOT NULL,
  raw_finding JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id, finding_id)
);

CREATE TABLE IF NOT EXISTS audit_llm_severity_rankings (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  suite TEXT NOT NULL,
  finding_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
  rank INTEGER NOT NULL,
  impact_rationale TEXT NOT NULL,
  PRIMARY KEY (run_id, suite, finding_id)
);

CREATE TABLE IF NOT EXISTS audit_pinned_runs (
  run_id TEXT NOT NULL REFERENCES audit_runs(run_id) ON DELETE CASCADE,
  pin_type TEXT NOT NULL CHECK (pin_type IN ('baseline', 'final', 'pinned')),
  label TEXT,
  pinned_by TEXT,
  pinned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, pin_type)
);

CREATE INDEX IF NOT EXISTS idx_audit_runs_created_at ON audit_runs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_runs_phase_suite ON audit_runs(phase, suite);
CREATE INDEX IF NOT EXISTS idx_audit_metrics_category ON audit_metrics(category);
CREATE INDEX IF NOT EXISTS idx_audit_requirement_rows_category ON audit_requirement_rows(category, status);
CREATE INDEX IF NOT EXISTS idx_audit_artifacts_retention ON audit_artifacts(retention_class);
