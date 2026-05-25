import { z } from 'zod';

export const auditCategories = [
  'type_safety',
  'bundle_size',
  'api_response_time',
  'database_query_efficiency',
  'test_coverage_quality',
  'runtime_error_edge_case',
  'accessibility_compliance',
  'security_audit',
] as const;

export const currentHarnessSuites = [
  'static',
  'bundle',
  'api',
  'database',
  'seed',
  'tests',
  'runtime',
  'accessibility',
  'security',
] as const;

export const suiteToCategory: Record<string, AuditCategory> = {
  static: 'type_safety',
  bundle: 'bundle_size',
  api: 'api_response_time',
  database: 'database_query_efficiency',
  tests: 'test_coverage_quality',
  runtime: 'runtime_error_edge_case',
  accessibility: 'accessibility_compliance',
  security: 'security_audit',
};

export const requiredDeliverableFieldsByCategory = {
  type_safety: [
    'total_any_types',
    'total_any_sources',
    'total_explicit_any_types',
    'total_implicit_any_types',
    'total_inferred_any_sources',
    'total_defaulted_generic_any_sources',
    'total_external_library_any_sources',
    'total_untyped_declaration_any_sources',
    'total_type_assertions',
    'total_type_assertions_using_as',
    'total_type_assertions_angle_bracket',
    'total_non_null_assertions',
    'total_ts_ignore_and_ts_expect_error',
    'strict_mode_enabled',
    'strict_mode_error_count_when_disabled',
    'top_5_violation_dense_files',
    'top_5_runtime_violation_dense_files',
    'top_5_test_violation_dense_files',
    'top_5_test_support_violation_dense_files',
    'violations_by_source_scope',
  ],
  bundle_size: [
    'total_production_bundle_size_kb',
    'initial_page_load_bundle_size_kb',
    'initial_page_load_bundle_gzip_kb',
    'initial_page_load_js_size_kb',
    'initial_page_load_js_gzip_kb',
    'largest_chunk_name_and_size',
    'chunk_count',
    'top_3_largest_dependencies',
    'unused_dependencies_identified',
  ],
  api_response_time: ['selected_5_endpoints', 'p50_ms', 'p95_ms', 'p99_ms'],
  database_query_efficiency: [
    'required_5_user_flows',
    'total_queries_per_flow',
    'slowest_query_time_ms',
    'n_plus_one_detected',
  ],
  test_coverage_quality: [
    'total_tests',
    'pass_count',
    'fail_count',
    'flaky_count',
    'suite_runtime_seconds',
    'critical_flows_with_zero_coverage',
    'line_coverage_percent_per_package',
    'branch_coverage_percent_per_package',
  ],
  runtime_error_edge_case: [
    'console_errors_during_normal_usage',
    'server_unhandled_promise_rejections',
    'network_disconnect_recovery_status',
    'missing_error_boundaries',
    'silent_failures_with_reproduction_steps',
  ],
  accessibility_compliance: [
    'lighthouse_accessibility_score_per_page',
    'total_critical_and_serious_violations',
    'total_critical_and_serious_rule_count',
    'keyboard_navigation_completeness',
    'keyboard_reachability_by_route',
    'color_contrast_failure_count',
    'missing_aria_labels_or_roles_with_locations',
    'axe_violations_by_impact',
    'accessibility_sample',
    'screen_reader_manual_test_status',
    'conformance_claim_status',
  ],
  security_audit: [
    'security_probe_runnable',
    'manual_review_attestation',
    'auth_session_vulnerabilities',
    'websocket_validation_failures',
    'input_sanitization_failures',
    'high_and_critical_dependency_cves',
    'vulnerable_dependency_feature_impact',
    'cors_csp_misconfiguration_status',
    'secrets_exposure_risk_status',
    'endpoints_missing_rate_limiting',
    'verbose_error_leakage_status',
  ],
} as const;

export const auditCategorySchema = z.enum(auditCategories);
export const currentHarnessSuiteSchema = z.enum(currentHarnessSuites);
export const deterministicStatusSchema = z.enum(['completed', 'complete', 'incomplete', 'failed', 'canceled', 'unknown']);
export const llmFindingStatusSchema = z.enum(['pending', 'running', 'completed', 'failed', 'not_configured']);
export const retentionClassSchema = z.enum(['permanent', 'long', 'medium', 'short', 'bulky_debug']);
export const redactionStatusSchema = z.enum(['sanitized', 'redacted', 'not_applicable']);

const jsonScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    jsonScalarSchema,
    z.array(jsonValueSchema),
    z.record(jsonValueSchema),
  ])
);

export const runManifestSchema = z.object({
  run_id: z.string().min(1),
  phase: z.string().min(1),
  suite: z.string().min(1),
  timestamp: z.string().min(1),
  git_sha: z.string().nullable().optional(),
  branch: z.string().nullable().optional(),
  ref: z.string().nullable().optional(),
  dirty_worktree: z.boolean().nullable().optional(),
  gitlab_pipeline_id: z.string().nullable().optional(),
  gitlab_job_id: z.string().nullable().optional(),
  audit_suite_version: z.string().nullable().optional(),
  audit_contract_version: z.string().nullable().optional(),
  audit_contract_hash: z.string().nullable().optional(),
  product_git_sha: z.string().nullable().optional(),
  audit_harness_git_sha: z.string().nullable().optional(),
  measurement_role: z.string().nullable().optional(),
  measurement_identity: jsonValueSchema.optional(),
  resolved_audit_contract: jsonValueSchema.optional(),
  dependency_lockfile_hash: z.string().nullable().optional(),
  runner_image_digest: z.string().nullable().optional(),
  audit_host_profile: z.string().nullable().optional(),
  cloud_provider: z.string().nullable().optional(),
  region: z.string().nullable().optional(),
  instance_type: z.string().nullable().optional(),
  disk_type: z.string().nullable().optional(),
  disk_size_gb: z.number().nullable().optional(),
  os_image: z.string().nullable().optional(),
  docker_version: z.string().nullable().optional(),
  node_version: z.string().nullable().optional(),
  pnpm_version: z.string().nullable().optional(),
  typescript_version: z.string().nullable().optional(),
  postgres_version: z.string().nullable().optional(),
  seed_dataset_id: z.string().nullable().optional(),
  seed_dataset_checksum: z.string().nullable().optional(),
  migration_hash: z.string().nullable().optional(),
  benchmark_settings: jsonValueSchema.optional(),
  environment: jsonValueSchema.optional(),
  feature_flags: z.record(z.string()).optional(),
  tool_versions: z.record(jsonValueSchema).optional(),
}).passthrough();

export const requirementCategoryReportSchema = z.object({
  category: auditCategorySchema.or(z.string().min(1)),
  status: z.string().min(1),
  values: z.record(jsonValueSchema).default({}),
  missing_fields: z.array(z.string()).default([]),
}).passthrough();

export const requirementReportSchema = z.object({
  suite: z.string().min(1),
  status: z.string().min(1),
  categories: z.array(requirementCategoryReportSchema),
}).passthrough();

export const artifactIndexEntrySchema = z.object({
  path: z.string().min(1),
  sha256: z.string().nullable().optional(),
  size_bytes: z.number().int().nonnegative().nullable().optional(),
  retention_class: retentionClassSchema.or(z.string().min(1)).default('medium'),
  suite_owner: z.string().nullable().optional(),
  redaction_status: redactionStatusSchema.or(z.string().min(1)).default('sanitized'),
  content_type: z.string().nullable().optional(),
  s3_uri: z.string().nullable().optional(),
}).passthrough();

export const artifactIndexSchema = z.object({
  artifacts: z.array(artifactIndexEntrySchema),
}).passthrough();

export const metricSchema = z.object({
  id: z.string().min(1),
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)),
  label: z.string().min(1),
  unit: z.string().nullable().optional(),
  value: jsonValueSchema,
  dimensions: z.record(jsonValueSchema).default({}),
  artifact_refs: z.array(z.string()).default([]),
}).passthrough();

export const suiteResultSchema = z.object({
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)),
  status: z.string().min(1),
  manifest_excerpt: z.record(jsonValueSchema).default({}),
  metric_count: z.number().int().nonnegative(),
  artifact_count: z.number().int().nonnegative(),
  methodology_artifact_ref: z.string().nullable().optional(),
  evidence_pack_ref: z.string().nullable().optional(),
  incomplete_reasons: z.array(z.string()).default([]),
}).passthrough();

export const requirementRowSchema = z.object({
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)),
  field: z.string().min(1),
  status: z.enum(['complete', 'incomplete']),
  value: jsonValueSchema.optional(),
  missing_reason: z.string().nullable().optional(),
}).passthrough();

export const comparabilityStatusSchema = z.enum(['comparable', 'not_comparable']);
export const overallComparabilityStatusSchema = z.enum(['all_comparable', 'partially_comparable', 'none_comparable']);

export const comparabilityDifferenceSchema = z.object({
  field: z.string().min(1),
  baseline_value: jsonValueSchema.optional(),
  candidate_value: jsonValueSchema.optional(),
  reason: z.string().min(1),
}).passthrough();

export const suiteComparabilitySchema = z.object({
  suite: z.string().min(1),
  status: comparabilityStatusSchema,
  differences: z.array(comparabilityDifferenceSchema).default([]),
}).passthrough();

export const comparabilityReportSchema = z.object({
  run_id: z.string().optional(),
  baseline_run_id: z.string().optional(),
  candidate_run_id: z.string().optional(),
  overall_status: overallComparabilityStatusSchema.optional(),
  suites: z.array(suiteComparabilitySchema).optional(),
  suite: z.string().optional(),
  category: z.string().optional(),
  comparable: z.string().optional(),
  differences: z.array(z.union([z.string(), comparabilityDifferenceSchema])).default([]),
  notes: z.array(z.string()).default([]),
}).passthrough();

export const artifactRecordSchema = artifactIndexEntrySchema.extend({
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)).optional(),
  local_path: z.string().nullable().optional(),
  object_key: z.string().nullable().optional(),
});

export const findingSeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'info']);

export const findingSchema = z.object({
  id: z.string().min(1),
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)),
  title: z.string().min(1),
  summary: z.string().min(1),
  severity: findingSeveritySchema,
  rank: z.number().int().positive(),
  evidence_refs: z.array(z.string()).default([]),
  metric_refs: z.array(z.string()).default([]),
  recommendation: z.string().min(1),
  llm_model: z.string().nullable().optional(),
  llm_prompt_hash: z.string().nullable().optional(),
  generated_at: z.string().min(1),
}).passthrough();

export const severityRankingSchema = z.object({
  run_id: z.string().min(1),
  suite: z.string().min(1),
  finding_id: z.string().min(1),
  severity: findingSeveritySchema,
  rank: z.number().int().positive(),
  impact_rationale: z.string().min(1),
}).passthrough();

export const evidencePackSchema = z.object({
  id: z.string().min(1),
  run_id: z.string().min(1),
  suite: z.string().min(1),
  category: auditCategorySchema.or(z.string().min(1)),
  generated_at: z.string().min(1),
  methodology_ref: z.string().nullable().optional(),
  metric_refs: z.array(z.string()).default([]),
  artifact_refs: z.array(z.string()).default([]),
  requirement_fields: z.array(requirementRowSchema).default([]),
  evidence: z.record(jsonValueSchema).default({}),
}).passthrough();

export const normalizedAuditRunSchema = z.object({
  run: z.object({
    run_id: z.string().min(1),
    phase: z.string().min(1),
    suite: z.string().min(1),
    category: auditCategorySchema.or(z.string().min(1)),
    status: z.enum(['completed', 'incomplete', 'failed', 'canceled']),
    created_at: z.string().min(1),
    git_sha: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    audit_contract_version: z.string().nullable().optional(),
    audit_contract_hash: z.string().nullable().optional(),
    llm_status: llmFindingStatusSchema,
    manifest: runManifestSchema,
  }).passthrough(),
  suites: z.array(suiteResultSchema),
  metrics: z.array(metricSchema),
  artifacts: z.array(artifactRecordSchema),
  requirement_rows: z.array(requirementRowSchema),
  comparability: comparabilityReportSchema,
  evidence_packs: z.array(evidencePackSchema),
  findings: z.array(findingSchema).default([]),
  severity_rankings: z.array(severityRankingSchema).default([]),
}).passthrough();

export type AuditCategory = z.infer<typeof auditCategorySchema>;
export type RunManifest = z.infer<typeof runManifestSchema>;
export type RequirementCategoryReport = z.infer<typeof requirementCategoryReportSchema>;
export type RequirementReport = z.infer<typeof requirementReportSchema>;
export type ArtifactIndex = z.infer<typeof artifactIndexSchema>;
export type ArtifactIndexEntry = z.infer<typeof artifactIndexEntrySchema>;
export type Metric = z.infer<typeof metricSchema>;
export type SuiteResult = z.infer<typeof suiteResultSchema>;
export type RequirementRow = z.infer<typeof requirementRowSchema>;
export type ComparabilityReport = z.infer<typeof comparabilityReportSchema>;
export type ArtifactRecord = z.infer<typeof artifactRecordSchema>;
export type Finding = z.infer<typeof findingSchema>;
export type SeverityRanking = z.infer<typeof severityRankingSchema>;
export type EvidencePack = z.infer<typeof evidencePackSchema>;
export type NormalizedAuditRun = z.infer<typeof normalizedAuditRunSchema>;

export function parseRunManifest(value: unknown): RunManifest {
  return runManifestSchema.parse(value);
}

export function parseRequirementReport(value: unknown): RequirementReport {
  return requirementReportSchema.parse(value);
}

export function parseArtifactIndex(value: unknown): ArtifactIndex {
  return artifactIndexSchema.parse(value);
}

export function parseComparabilityReport(value: unknown): ComparabilityReport {
  return comparabilityReportSchema.parse(value);
}

export function parseNormalizedAuditRun(value: unknown): NormalizedAuditRun {
  return normalizedAuditRunSchema.parse(value);
}

export function deterministicRunStatus(status: string): 'completed' | 'incomplete' | 'failed' | 'canceled' {
  if (status === 'complete' || status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'canceled') return 'canceled';
  return 'incomplete';
}

export function categoryForSuite(suite: string): AuditCategory | string {
  return suiteToCategory[suite] ?? suite;
}

export function requiredFieldsForCategory(category: string): readonly string[] {
  return requiredDeliverableFieldsByCategory[category as AuditCategory] ?? [];
}

export function missingFieldReason(field: string, report: RequirementCategoryReport): string {
  const explicitReason = report.missing_fields.find((item) => item === field || item.startsWith(`${field}:`));
  if (!explicitReason) return `${field} was not emitted by the deterministic suite.`;
  const [, ...reason] = explicitReason.split(':');
  return reason.join(':').trim() || explicitReason;
}
