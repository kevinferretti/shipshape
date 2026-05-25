import fsp from 'node:fs/promises';
import path from 'node:path';
import { artifactsRoot, categories, getArg, pathExists, readJson, repoRoot, writeText } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const reportPath = phase === 'baseline'
  ? path.join(repoRoot, 'audit/AUDIT_REPORT.md')
  : path.join(repoRoot, 'audit/AFTER_REPORT.md');

const latest = await loadLatestRuns(phase);
const sections = [];
for (const category of categories) {
  sections.push(renderCategory(category, latest));
}
const gateSummary = renderGateSummary(latest);

const report = `# ${phase === 'baseline' ? 'Baseline Audit Report' : 'After Audit Report'}

Generated: ${new Date().toISOString()}

Phase: \`${phase}\`

This report is generated from deterministic artifacts under \`audit/artifacts/${phase}/\`.

${gateSummary}

${sections.join('\n\n')}
`;

await writeText(reportPath, report);
console.log(`Report written: ${path.relative(process.cwd(), reportPath)}`);

async function loadLatestRuns(selectedPhase) {
  const phaseDir = path.join(artifactsRoot, selectedPhase);
  if (!(await pathExists(phaseDir))) return {};
  const latest = {};
  for (const file of await fsp.readdir(phaseDir)) {
    if (!/^latest-.*\.json$/.test(file)) continue;
    const pointer = await readJson(path.join(phaseDir, file));
    const runPath = path.join(repoRoot, pointer.path);
    const metricsPath = path.join(runPath, 'metrics.json');
    const requirementsPath = path.join(runPath, 'requirement-report.json');
    if (!(await pathExists(metricsPath))) continue;
    latest[pointer.suite] = {
      ...pointer,
      relativePath: pointer.path,
      metrics: await readJson(metricsPath),
      requirements: await readJson(requirementsPath),
      manifest: await readJsonIfExists(path.join(runPath, 'manifest.json')),
      runContext: await readJsonIfExists(path.join(runPath, 'run-context.json')),
      methodology: await readTextIfExists(path.join(runPath, 'methodology.md')),
      artifactIndex: await readJsonIfExists(path.join(runPath, 'artifact-index.json')),
    };
  }
  return latest;
}

async function readJsonIfExists(filePath) {
  return await pathExists(filePath) ? readJson(filePath) : null;
}

async function readTextIfExists(filePath) {
  return await pathExists(filePath) ? fsp.readFile(filePath, 'utf8') : null;
}

function renderGateSummary(latestRuns) {
  const rows = categories.map((category) => {
    const run = findRunForCategory(category, latestRuns);
    const status = categoryStatus(category, run);
    const missing = missingFields(category, run);
    return { category, status, missingCount: missing.length };
  });
  const complete = rows.filter((row) => row.status === 'complete');
  const incomplete = rows.filter((row) => row.status !== 'complete');
  const gate = incomplete.length === 0 ? 'PASS' : 'BLOCKED';
  return `## Audit Gate Status

Baseline completeness gate: \`${gate}\`

- Complete categories: ${complete.length}/${rows.length}
- Incomplete categories: ${incomplete.length === 0 ? 'None' : incomplete.map((row) => `${title(row.category)} (${row.status}, ${row.missingCount} missing)`).join('; ')}

Product behavior improvements must not begin until this gate is \`PASS\` for all 8 categories.
`;
}

function renderCategory(category, latestRuns) {
  const run = findRunForCategory(category, latestRuns);
  if (!run) {
    const missing = ['No artifact run found for this category.'];
    return `## ${title(category)}

### Audit Deliverable

${renderAuditDeliverable(category, {}, missing)}
`;
  }

  const categoryReport = (run.requirements.categories || []).find((item) => item.category === category);
  const values = categoryReport?.values || run.metrics.deliverable_values || {};
  const missing = Array.from(new Set(categoryReport?.missing_fields || run.metrics.missing_fields || []));
  const deliverable = renderAuditDeliverable(category, values, missing);
  const command = extractCommand(run.methodology);
  const methodology = summarizeMethodology(run.methodology);
  const impact = impactRanking(category, categoryReport?.status || run.metrics.status || 'unknown', values, missing);

  return `## ${title(category)}

### Methodology And Commands

- Command: ${command ? `\`${command}\`` : 'Not recorded.'}
- Methodology: ${methodology}

### Impact Ranking

- ${impact}

### Audit Deliverable

${deliverable}
`;
}

function findRunForCategory(category, runs) {
  const preferred = {
    type_safety: 'static',
    bundle_size: 'bundle',
    api_response_time: 'api',
    database_query_efficiency: 'database',
    test_coverage_quality: 'tests',
    runtime_error_edge_case: 'runtime',
    accessibility_compliance: 'accessibility',
    security_audit: 'security',
  }[category];
  return runs[preferred] || Object.values(runs).find((run) =>
    (run.requirements.categories || []).some((item) => item.category === category)
  );
}

function renderAuditDeliverable(category, values) {
  if (category === 'type_safety') return metricTable([
    ['Total `any` types', numberOrMissing(values.total_any_types)],
    ['Total type assertions (`as`)', numberOrMissing(values.total_type_assertions_using_as ?? values.total_type_assertions)],
    ['Total non-null assertions (`!`)', numberOrMissing(values.total_non_null_assertions)],
    ['Total `@ts-ignore` / `@ts-expect-error`', numberOrMissing(values.total_ts_ignore_and_ts_expect_error)],
    ['Strict mode enabled?', yesNo(values.strict_mode_enabled)],
    ['Strict mode error count (if disabled)', numberOrMissing(values.strict_mode_error_count_when_disabled)],
    ['Top 5 violation-dense files', formatTopFiles(values.top_5_violation_dense_files)],
  ]);

  if (category === 'bundle_size') return metricTable([
    ['Total production bundle size', formatKbValue(values.total_production_bundle_size_kb)],
    ['Initial page load bundle size (JS + CSS)', formatKbWithGzip(values.initial_page_load_bundle_size_kb, values.initial_page_load_bundle_gzip_kb)],
    ['Initial page load JS size', formatKbWithGzip(values.initial_page_load_js_size_kb, values.initial_page_load_js_gzip_kb)],
    ['Largest chunk', formatLargestChunk(values.largest_chunk_name_and_size)],
    ['Number of chunks', numberOrMissing(values.chunk_count)],
    ['Top 3 largest dependencies', formatDependencies(values.top_3_largest_dependencies)],
    ['Unused dependencies identified', formatList(values.unused_dependencies_identified)],
  ]);

  if (category === 'api_response_time') {
    const endpoints = values.selected_5_endpoints?.length
      ? values.selected_5_endpoints
      : uniqueKeys(values.p50_ms, values.p95_ms, values.p99_ms);
    const rows = (endpoints.length ? endpoints : numberedMissingRows(5)).map((endpoint, index) => [
      endpoints.length ? `${index + 1}. ${endpoint}` : endpoint,
      formatMs(recordValue(values.p50_ms, endpoint)),
      formatMs(recordValue(values.p95_ms, endpoint)),
      formatMs(recordValue(values.p99_ms, endpoint)),
    ]);
    return markdownTable(['Endpoint', 'P50', 'P95', 'P99'], rows);
  }

  if (category === 'database_query_efficiency') {
    const flows = values.required_5_user_flows?.length
      ? values.required_5_user_flows
      : ['load main page', 'view a document', 'list issues', 'load sprint board', 'search content'];
    const rows = flows.map((flow) => [
      databaseFlowLabel(flow),
      numberOrMissing(recordValue(values.total_queries_per_flow, flow)),
      formatMs(recordValue(values.slowest_query_time_ms, flow)),
      yesNo(recordValue(values.n_plus_one_detected, flow)),
    ]);
    return markdownTable(['User Flow', 'Total Queries', 'Slowest Query (ms)', 'N+1 Detected?'], rows);
  }

  if (category === 'test_coverage_quality') return metricTable([
    ['Total tests', numberOrMissing(values.total_tests)],
    ['Pass / Fail / Flaky', [
      numberOrMissing(values.pass_count),
      numberOrMissing(values.fail_count),
      numberOrMissing(values.flaky_count),
    ].join(' / ')],
    ['Suite runtime', formatSeconds(values.suite_runtime_seconds)],
    ['Critical flows with zero coverage', formatList(values.critical_flows_with_zero_coverage)],
    ['Code coverage % (if measured)', formatCoverage(values.line_coverage_percent_per_package, values.branch_coverage_percent_per_package)],
  ]);

  if (category === 'runtime_error_edge_case') return metricTable([
    ['Console errors during normal usage', numberOrMissing(values.console_errors_during_normal_usage)],
    ['Unhandled promise rejections (server)', numberOrMissing(values.server_unhandled_promise_rejections)],
    ['Network disconnect recovery', textOrMissing(values.network_disconnect_recovery_status)],
    ['Missing error boundaries', formatList(values.missing_error_boundaries)],
    ['Silent failures identified', formatFindings(values.silent_failures_with_reproduction_steps)],
  ]);

  if (category === 'accessibility_compliance') return metricTable([
    ['Lighthouse accessibility score (per page)', formatRecord(values.lighthouse_accessibility_score_per_page, (score) => numberOrMissing(score))],
    ['Total Critical/Serious violations', `${numberOrMissing(values.total_critical_and_serious_violations)} node instances / ${numberOrMissing(values.total_critical_and_serious_rule_count)} rules`],
    ['Keyboard navigation completeness', textOrMissing(values.keyboard_navigation_completeness)],
    ['Keyboard reachability by route', formatRecord(values.keyboard_reachability_by_route)],
    ['Color contrast failures', numberOrMissing(values.color_contrast_failure_count)],
    ['Missing ARIA labels or roles', formatFindings(values.missing_aria_labels_or_roles_with_locations)],
    ['Axe violations by impact', formatRecord(values.axe_violations_by_impact)],
    ['Accessibility sample', formatAccessibilitySample(values.accessibility_sample)],
    ['Screen reader manual test status', textOrMissing(values.screen_reader_manual_test_status)],
    ['Conformance claim status', textOrMissing(values.conformance_claim_status)],
  ]);

  if (category === 'security_audit') return metricTable([
    ['Security probe tool', values.security_probe_runnable === true ? 'Runnable: Yes' : 'Runnable: MISSING'],
    ['Manual review attestation', formatManualReviewAttestation(values.manual_review_attestation)],
    ['Auth/session vulnerabilities found', formatFindings(values.auth_session_vulnerabilities)],
    ['WebSocket validation failures', formatFindings(values.websocket_validation_failures)],
    ['Input sanitization failures', formatFindings(values.input_sanitization_failures)],
    ['High/Critical CVEs in dependencies', formatCves(values.high_and_critical_dependency_cves, values.high_and_critical_dependency_cve_list)],
    ['CORS/CSP misconfiguration', formatCorsCsp(values.cors_csp_misconfiguration_status)],
    ['Secrets exposure risk', formatSecretRisk(values.secrets_exposure_risk_status, values.secrets_exposure_risk_details)],
    ['Rate limiting absent on endpoints', formatList(values.endpoints_missing_rate_limiting)],
    ['Verbose error leakage', formatVerboseError(values.verbose_error_leakage_status)],
  ]);

  return metricTable(Object.entries(values).map(([key, value]) => [key, formatCellValue(value)]));
}

function metricTable(rows) {
  return markdownTable(['Metric', phase === 'baseline' ? 'Your Baseline' : 'Measured Value'], rows);
}

function markdownTable(headers, rows) {
  return [
    `| ${headers.map(tableCell).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(tableCell).join(' | ')} |`),
  ].join('\n');
}

function tableCell(value) {
  return String(value ?? 'MISSING')
    .replaceAll('|', '\\|')
    .replace(/\r?\n/g, '<br>');
}

function numberOrMissing(value) {
  return value === null || value === undefined || value === '' ? 'MISSING' : String(value);
}

function textOrMissing(value) {
  return value === null || value === undefined || value === '' ? 'MISSING' : String(value);
}

function yesNo(value) {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return textOrMissing(value);
}

function formatMs(value) {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value}ms`;
}

function formatSeconds(value) {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value}s`;
}

function formatKbValue(value) {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value} KB`;
}

function formatKbWithGzip(value, gzipValue) {
  if (value === null || value === undefined || value === '') return 'MISSING';
  const gzip = gzipValue === null || gzipValue === undefined || gzipValue === '' ? '' : `, gzip ${gzipValue} KB`;
  return `${value} KB${gzip}`;
}

function formatLargestChunk(chunk) {
  if (!chunk) return 'MISSING';
  const gzip = chunk.gzip_kb === null || chunk.gzip_kb === undefined ? '' : `, gzip ${chunk.gzip_kb} KB`;
  return `${chunk.name || 'unknown'} (${numberOrMissing(chunk.size_kb)} KB${gzip})`;
}

function formatTopFiles(files) {
  return formatList(files, (item) => `${item.file || 'unknown'} (${numberOrMissing(item.total)} violations)`);
}

function formatDependencies(dependencies) {
  return formatList(dependencies, (item) => `${item.name || 'unknown'} (${numberOrMissing(item.bundled_size_kb ?? item.installed_size_kb)} KB)`);
}

function formatList(value, formatter = (item) => String(item)) {
  if (value === null || value === undefined) return 'MISSING';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None';
    return value.map(formatter).join('<br>');
  }
  if (typeof value === 'object') return formatRecord(value);
  return String(value);
}

function formatRecord(record, formatter = (item) => formatCellValue(item)) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record === null || record === undefined ? 'MISSING' : String(record);
  const entries = Object.entries(record);
  if (entries.length === 0) return 'None';
  return entries.map(([key, value]) => `${key}: ${formatter(value)}`).join('<br>');
}

function formatCoverage(lineCoverage, branchCoverage) {
  const line = lineCoverage || {};
  const branch = branchCoverage || {};
  const lineText = `line web: ${formatPercent(line.web)} / api: ${formatPercent(line.api)}`;
  const branchText = `branch web: ${formatPercent(branch.web)} / api: ${formatPercent(branch.api)}`;
  if (!lineCoverage && !branchCoverage) return 'MISSING';
  return `${lineText}<br>${branchText}`;
}

function formatPercent(value) {
  return value === null || value === undefined ? 'MISSING' : `${value}%`;
}

function formatFindings(value) {
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None';
    const limit = 10;
    const shown = value.slice(0, limit).map(formatFinding);
    if (value.length > limit) shown.push(`+${value.length - limit} more in artifact`);
    return shown.join('<br>');
  }
  return formatList(value, formatFinding);
}

function formatFinding(item) {
  if (!item || typeof item !== 'object') return String(item);
  const label = item.title || item.id || item.area || item.route || item.type || 'finding';
  const severity = item.severity || item.impact;
  const prefix = severity ? `${severity}: ` : '';
  const steps = Array.isArray(item.reproduction_steps) && item.reproduction_steps.length > 0
    ? ` (${item.reproduction_steps.join('; ')})`
    : '';
  return `${prefix}${label}${steps}`;
}

function formatAccessibilitySample(sample) {
  if (!sample || typeof sample !== 'object') return 'MISSING';
  const routes = Array.isArray(sample.resolved_routes)
    ? sample.resolved_routes.map((item) => item.route || item.route_template).filter(Boolean).join(', ')
    : 'MISSING';
  return [
    `sample_hash: ${sample.sample_hash || 'MISSING'}`,
    `routes: ${routes || 'None'}`,
    `document_counts: ${formatRecord(sample.document_counts_by_type)}`,
  ].join('<br>');
}

function formatCves(count, cves) {
  const countText = numberOrMissing(count);
  const details = formatList(cves, (item) => `${item.severity || 'unknown'}: ${item.name || 'unknown'}`);
  return `${countText}${details === 'None' || details === 'MISSING' ? '' : `<br>${details}`}`;
}

function formatCorsCsp(status) {
  if (!status) return 'MISSING';
  const misconfigured = typeof status.misconfigured === 'boolean'
    ? status.misconfigured
    : status.csp_present === false;
  const details = Object.entries(status).map(([key, value]) => `${key}: ${formatCellValue(value)}`).join(', ');
  return `${misconfigured ? 'Yes' : 'No'}: ${status.summary || details}`;
}

function formatSecretRisk(status, details) {
  if (!status) return 'MISSING';
  const statusObject = status && typeof status === 'object' && !Array.isArray(status) ? status : null;
  const statusText = statusObject ? statusObject.status || 'MISSING' : String(status);
  const exposed = statusObject
    ? Boolean(statusObject.exposure_risk)
    : !/^no_/i.test(String(status));
  const findings = formatFindings(details);
  return `${exposed ? 'Yes' : 'No'}: ${statusText}${statusObject?.summary ? `: ${statusObject.summary}` : ''}${findings === 'None' || findings === 'MISSING' ? '' : `<br>${findings}`}`;
}

function formatVerboseError(status) {
  if (!status) return 'MISSING';
  if (status && typeof status === 'object' && !Array.isArray(status)) {
    const examples = formatList(status.examples);
    return `${status.leakage_detected ? 'Yes' : 'No'}: ${status.status || 'MISSING'}${status.summary ? `: ${status.summary}` : ''}${examples === 'None' || examples === 'MISSING' ? '' : `<br>${examples}`}`;
  }
  const normalized = String(status).toLowerCase();
  const leaked = /^(no_|not_|none)/.test(normalized)
    ? false
    : /fail|leak|yes|detected/.test(normalized);
  return `${leaked ? 'Yes' : 'No'}: ${status}`;
}

function formatManualReviewAttestation(attestation) {
  if (!attestation || typeof attestation !== 'object') return 'MISSING';
  return [
    `status: ${attestation.status || 'MISSING'}`,
    `reviewed_by: ${attestation.reviewed_by || 'MISSING'}`,
    `reviewed_at: ${attestation.reviewed_at || 'MISSING'}`,
    `source_path: ${attestation.source_path || 'MISSING'}`,
  ].join('<br>');
}

function formatCellValue(value) {
  if (value === null || value === undefined) return 'MISSING';
  if (typeof value === 'boolean') return yesNo(value);
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  if (Array.isArray(value)) return formatList(value);
  return JSON.stringify(value);
}

function uniqueKeys(...records) {
  return Array.from(new Set(records.flatMap((record) =>
    record && typeof record === 'object' && !Array.isArray(record) ? Object.keys(record) : []
  )));
}

function numberedMissingRows(count) {
  return Array.from({ length: count }, (_, index) => `${index + 1}. MISSING`);
}

function recordValue(record, key) {
  if (!record || typeof record !== 'object') return undefined;
  if (Object.hasOwn(record, key)) return record[key];
  const found = Object.keys(record).find((item) => item.toLowerCase() === String(key).toLowerCase());
  return found ? record[found] : undefined;
}

function databaseFlowLabel(value) {
  const labels = {
    'load main page': 'Load main page',
    'view a document': 'View a document',
    'list issues': 'List issues',
    'load sprint board': 'Load sprint board',
    'search content': 'Search content',
  };
  return labels[String(value).toLowerCase()] || String(value);
}

function categoryStatus(category, run) {
  if (!run) return 'missing';
  const categoryReport = (run.requirements.categories || []).find((item) => item.category === category);
  return categoryReport?.status || run.metrics.status || 'unknown';
}

function missingFields(category, run) {
  if (!run) return ['No artifact run found for this category.'];
  const categoryReport = (run.requirements.categories || []).find((item) => item.category === category);
  return Array.from(new Set(categoryReport?.missing_fields || run.metrics.missing_fields || []));
}

function title(category) {
  return category.split('_').map((part) => part[0].toUpperCase() + part.slice(1)).join(' ');
}

function extractCommand(methodology) {
  const match = methodology?.match(/Command:\s*`([^`]+)`/);
  return match ? match[1] : null;
}

function summarizeMethodology(methodology) {
  if (!methodology) return 'Methodology artifact missing.';
  const lines = methodology
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('Command:') && !line.endsWith(':') && !line.startsWith('- '));
  return lines[0] || 'See artifact methodology file.';
}

function impactRanking(category, status, values, missing) {
  if (status !== 'complete') {
    return `Blocking: ${missing.length || 1} required field(s) are unavailable, so this category cannot satisfy the audit gate yet.`;
  }

  if (category === 'type_safety') {
    const total = Number(values.total_any_types || 0)
      + Number(values.total_type_assertions ?? values.total_type_assertions_using_as ?? 0)
      + Number(values.total_non_null_assertions || 0)
      + Number(values.total_ts_ignore_and_ts_expect_error || 0);
    if (total >= 500) return `High: ${total} measured type-safety violations create a broad refactor and regression surface.`;
    if (total >= 100) return `Medium: ${total} measured type-safety violations should be reduced in targeted hotspots.`;
    return `Low: ${total} measured type-safety violations.`;
  }

  if (category === 'bundle_size') {
    const totalKb = Number(values.total_production_bundle_size_kb || 0);
    const initialKb = Number(values.initial_page_load_bundle_size_kb || 0);
    const largestKb = Number(values.largest_chunk_name_and_size?.size_kb || 0);
    const initialText = initialKb > 0 ? `, ${initialKb} KB initial page load` : '';
    if (largestKb > 500 || totalKb > 1024 || initialKb > 500) return `High: ${totalKb} KB total bundle${initialText}, and ${largestKb} KB largest chunk indicate meaningful load-time risk.`;
    if (largestKb > 250 || totalKb > 512 || initialKb > 250) return `Medium: ${totalKb} KB total bundle${initialText}, and ${largestKb} KB largest chunk.`;
    return `Low: ${totalKb} KB total bundle.`;
  }

  return 'Baseline values are captured; improvement priority should be selected from the measured bottlenecks in this artifact.';
}
