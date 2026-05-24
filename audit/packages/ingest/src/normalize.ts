import fsp from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  ArtifactIndex,
  ArtifactIndexEntry,
  ArtifactRecord,
  categoryForSuite,
  deterministicRunStatus,
  EvidencePack,
  jsonValueSchema,
  Metric,
  missingFieldReason,
  NormalizedAuditRun,
  parseArtifactIndex,
  parseComparabilityReport,
  parseNormalizedAuditRun,
  parseRequirementReport,
  parseRunManifest,
  RequirementCategoryReport,
  RequirementRow,
  requiredFieldsForCategory,
  SuiteResult,
} from '@ship/audit-schema';
import { contentTypeForPath, hashFile, listFiles, normalizePath, pathExists, readJsonFile } from './fs-utils.js';

export interface NormalizeOptions {
  repoRoot: string;
  runDir: string;
  contractPath?: string;
  s3Bucket?: string;
  s3Prefix?: string;
}

export async function normalizeRunDirectory(options: NormalizeOptions): Promise<NormalizedAuditRun> {
  const runDir = path.resolve(options.runDir);
  const manifest = parseRunManifest(await readRequiredJson(path.join(runDir, 'manifest.json')));
  const runContext = await readJsonIfExists(path.join(runDir, 'run-context.json'));
  const manifestWithContext = parseRunManifest({
    ...manifest,
    ...(runContext ? { run_context: runContext } : {}),
  });
  const metricsRaw = await readRequiredJson(path.join(runDir, 'metrics.json'));
  const requirementReport = parseRequirementReport(await readRequiredJson(path.join(runDir, 'requirement-report.json')));
  const artifactIndex = await readArtifactIndex(runDir);
  const comparability = parseComparabilityReport(
    await readJsonIfExists(path.join(runDir, 'comparability-report.json')) ?? {
      suite: manifest.suite,
      comparable: 'not_compared',
      differences: [],
      notes: ['No comparability report was emitted for this run.'],
    }
  );
  const contractMappings = await readContractMappings(options.contractPath);
  const categoryReports = requirementReport.categories.length > 0
    ? requirementReport.categories
    : [emptyCategoryReport(String(categoryForSuite(manifest.suite)))];
  const primaryCategory = String(categoryReports[0]?.category ?? categoryForSuite(manifest.suite));

  const artifacts = await normalizeArtifacts({
    artifactIndex,
    runDir,
    repoRoot: options.repoRoot,
    manifestSuite: manifest.suite,
    category: primaryCategory,
    runId: manifest.run_id,
    s3Bucket: options.s3Bucket,
    s3Prefix: options.s3Prefix,
  });
  const requirementRows = categoryReports.flatMap((report) =>
    normalizeRequirementRows({
      runId: manifest.run_id,
      suite: manifest.suite,
      report,
      contractFields: contractMappings.get(String(report.category)) ?? [...requiredFieldsForCategory(String(report.category))],
    })
  );
  const metrics = categoryReports.flatMap((report) =>
    normalizeMetrics({
      runId: manifest.run_id,
      suite: manifest.suite,
      category: String(report.category),
      values: report.values,
    })
  );
  const evidencePacks = categoryReports.map((report) =>
    buildEvidencePack({
      manifest,
      report,
      metrics,
      artifacts,
      requirementRows,
      metricsRaw,
    })
  );
  const incompleteReasons = requirementRows
    .filter((row) => row.status === 'incomplete')
    .map((row) => `${row.category}.${row.field}: ${row.missing_reason}`);
  const status = incompleteReasons.length > 0
    ? 'incomplete'
    : deterministicRunStatus(requirementReport.status);
  const suites: SuiteResult[] = [{
    run_id: manifest.run_id,
    suite: manifest.suite,
    category: primaryCategory,
    status: requirementReport.status,
    manifest_excerpt: {
      git_sha: manifestWithContext.git_sha ?? null,
      branch: manifestWithContext.branch ?? null,
      audit_contract_hash: manifestWithContext.audit_contract_hash ?? null,
      dependency_lockfile_hash: manifestWithContext.dependency_lockfile_hash ?? null,
    },
    metric_count: metrics.length,
    artifact_count: artifacts.length,
    methodology_artifact_ref: artifactPathIfPresent(artifacts, 'methodology.md'),
    evidence_pack_ref: `${manifest.run_id}-${primaryCategory}-evidence-pack.json`,
    incomplete_reasons: incompleteReasons,
  }];

  return parseNormalizedAuditRun({
    run: {
      run_id: manifest.run_id,
      phase: manifest.phase,
      suite: manifest.suite,
      category: primaryCategory,
      status,
      created_at: manifest.timestamp,
      git_sha: manifest.git_sha ?? null,
      branch: manifest.branch ?? null,
      audit_contract_version: manifest.audit_contract_version ?? null,
      audit_contract_hash: manifest.audit_contract_hash ?? null,
      llm_status: 'pending',
      manifest: manifestWithContext,
    },
    suites,
    metrics,
    artifacts,
    requirement_rows: requirementRows,
    comparability,
    evidence_packs: evidencePacks,
    findings: [],
    severity_rankings: [],
  });
}

async function readRequiredJson(filePath: string): Promise<unknown> {
  if (!(await pathExists(filePath))) {
    throw new Error(`Required audit artifact is missing: ${filePath}`);
  }
  return readJsonFile(filePath);
}

async function readJsonIfExists(filePath: string): Promise<unknown | null> {
  return await pathExists(filePath) ? readJsonFile(filePath) : null;
}

async function readArtifactIndex(runDir: string): Promise<ArtifactIndex> {
  const artifactIndexPath = path.join(runDir, 'artifact-index.json');
  if (await pathExists(artifactIndexPath)) {
    return parseArtifactIndex(await readJsonFile(artifactIndexPath));
  }
  const entries: ArtifactIndexEntry[] = [];
  for (const filePath of await listFiles(runDir)) {
    const relative = normalizePath(path.relative(runDir, filePath));
    entries.push({
      path: relative,
      sha256: await hashFile(filePath),
      size_bytes: (await fsp.stat(filePath)).size,
      retention_class: retentionClassForPath(relative),
      redaction_status: 'sanitized',
      content_type: contentTypeForPath(filePath),
    });
  }
  return parseArtifactIndex({ artifacts: entries });
}

async function readContractMappings(contractPath: string | undefined): Promise<Map<string, string[]>> {
  if (!contractPath || !(await pathExists(contractPath))) return new Map();
  const parsed = parseYaml(await fsp.readFile(contractPath, 'utf8')) as {
    required_deliverable_mappings?: Record<string, { deliverable_values?: string[] }>;
  } | null;
  const mappings = new Map<string, string[]>();
  for (const [category, config] of Object.entries(parsed?.required_deliverable_mappings ?? {})) {
    mappings.set(category, Array.isArray(config.deliverable_values) ? config.deliverable_values : []);
  }
  return mappings;
}

function emptyCategoryReport(category: string): RequirementCategoryReport {
  return {
    category,
    status: 'incomplete',
    values: {},
    missing_fields: [`${category}: requirement report did not include this category`],
  };
}

function normalizeRequirementRows(input: {
  runId: string;
  suite: string;
  report: RequirementCategoryReport;
  contractFields: readonly string[];
}): RequirementRow[] {
  const valueFields = Object.keys(input.report.values);
  const missingFields = input.report.missing_fields.map((item) => item.split(':')[0]?.trim()).filter((item): item is string => Boolean(item));
  const fields = Array.from(new Set([...input.contractFields, ...valueFields, ...missingFields])).sort();
  return fields.map((field) => {
    const value = input.report.values[field];
    const fieldIsMissing = missingFields.includes(field) || value === undefined || value === null;
    return {
      run_id: input.runId,
      suite: input.suite,
      category: String(input.report.category),
      field,
      status: fieldIsMissing ? 'incomplete' : 'complete',
      ...(fieldIsMissing ? {} : { value: jsonValueSchema.parse(value) }),
      missing_reason: fieldIsMissing ? missingFieldReason(field, input.report) : null,
    };
  });
}

function normalizeMetrics(input: {
  runId: string;
  suite: string;
  category: string;
  values: Record<string, unknown>;
}): Metric[] {
  return Object.entries(input.values).map(([field, value]) => ({
    id: `${input.category}.${field}`,
    run_id: input.runId,
    suite: input.suite,
    category: input.category,
    label: field,
    unit: inferUnit(field),
    value: jsonValueSchema.parse(value ?? null),
    dimensions: {},
    artifact_refs: ['metrics.json', 'requirement-report.json'],
  }));
}

async function normalizeArtifacts(input: {
  artifactIndex: ArtifactIndex;
  runDir: string;
  repoRoot: string;
  manifestSuite: string;
  category: string;
  runId: string;
  s3Bucket?: string;
  s3Prefix?: string;
}): Promise<ArtifactRecord[]> {
  return Promise.all(input.artifactIndex.artifacts.map(async (artifact) => {
    const localPath = path.join(input.runDir, artifact.path);
    const objectKey = input.s3Bucket
      ? normalizePath(path.posix.join(input.s3Prefix ?? 'audit-runs', input.runId, artifact.path))
      : null;
    const sizeBytes = artifact.size_bytes ?? await statSizeOrNull(localPath);
    return {
      ...artifact,
      run_id: input.runId,
      suite: artifact.suite_owner ?? input.manifestSuite,
      category: input.category,
      size_bytes: sizeBytes,
      sha256: artifact.sha256 ?? (await pathExists(localPath) ? await hashFile(localPath) : null),
      content_type: artifact.content_type ?? contentTypeForPath(artifact.path),
      local_path: normalizePath(path.relative(input.repoRoot, localPath)),
      object_key: objectKey,
      s3_uri: objectKey && input.s3Bucket ? `s3://${input.s3Bucket}/${objectKey}` : null,
    };
  }));
}

async function statSizeOrNull(filePath: string): Promise<number | null> {
  return await pathExists(filePath) ? (await fsp.stat(filePath)).size : null;
}

function buildEvidencePack(input: {
  manifest: { run_id: string; suite: string; timestamp: string };
  report: RequirementCategoryReport;
  metrics: Metric[];
  artifacts: ArtifactRecord[];
  requirementRows: RequirementRow[];
  metricsRaw: unknown;
}): EvidencePack {
  const category = String(input.report.category);
  const metricRefs = input.metrics.filter((metric) => metric.category === category).map((metric) => metric.id);
  const requirementFields = input.requirementRows.filter((row) => row.category === category);
  return {
    id: `${input.manifest.run_id}:${category}`,
    run_id: input.manifest.run_id,
    suite: input.manifest.suite,
    category,
    generated_at: input.manifest.timestamp,
    methodology_ref: artifactPathIfPresent(input.artifacts, 'methodology.md'),
    metric_refs: metricRefs,
    artifact_refs: input.artifacts.map((artifact) => artifact.path),
    requirement_fields: requirementFields,
    evidence: {
      category_status: input.report.status,
      deliverable_values: input.report.values,
      missing_fields: input.report.missing_fields,
      raw_metric_keys: typeof input.metricsRaw === 'object' && input.metricsRaw ? Object.keys(input.metricsRaw) : [],
    },
  };
}

function artifactPathIfPresent(artifacts: ArtifactRecord[], relativePath: string): string | null {
  return artifacts.some((artifact) => artifact.path === relativePath) ? relativePath : null;
}

function inferUnit(field: string): string | null {
  if (field.endsWith('_ms') || field.includes('_ms_')) return 'ms';
  if (field.endsWith('_seconds')) return 'seconds';
  if (field.endsWith('_kb')) return 'KB';
  if (field.endsWith('_percent')) return 'percent';
  if (field.includes('_count') || field.endsWith('_tests') || field.endsWith('_violations')) return 'count';
  return null;
}

function retentionClassForPath(relativePath: string): string {
  if (/^(manifest|metrics|requirement-report|comparability-report|artifact-index|run-context)\.json$/.test(relativePath)) {
    return 'permanent';
  }
  if (relativePath === 'methodology.md' || relativePath.endsWith('-summary.json')) return 'permanent';
  if (relativePath.endsWith('.html') || relativePath.endsWith('.md')) return 'medium';
  if (/\b(trace|video|screenshot|har|logs?)\b/i.test(relativePath)) return 'short';
  return 'medium';
}
