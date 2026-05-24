import { useEffect, useMemo, useState } from 'react';
import { fetchComparison, fetchRun, fetchRuns } from './api';
import { Artifact, Finding, RequirementRow, RunComparison, RunDetail, RunSummary } from './types';

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [selectedRun, setSelectedRun] = useState<RunDetail | null>(null);
  const [baselineRunId, setBaselineRunId] = useState<string>('');
  const [candidateRunId, setCandidateRunId] = useState<string>('');
  const [comparison, setComparison] = useState<RunComparison | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchRuns()
      .then((items) => {
        setRuns(items);
        const firstRun = items[0]?.run_id ?? '';
        setSelectedRunId(firstRun);
        setBaselineRunId(items.find((run) => run.phase === 'baseline')?.run_id ?? firstRun);
        setCandidateRunId(items.find((run) => run.phase !== 'baseline')?.run_id ?? items[1]?.run_id ?? firstRun);
      })
      .catch((caught: unknown) => setError(errorMessage(caught)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!selectedRunId) {
      setSelectedRun(null);
      return;
    }
    fetchRun(selectedRunId)
      .then(setSelectedRun)
      .catch((caught: unknown) => setError(errorMessage(caught)));
  }, [selectedRunId]);

  useEffect(() => {
    if (!baselineRunId || !candidateRunId || baselineRunId === candidateRunId) {
      setComparison(null);
      return;
    }
    fetchComparison(baselineRunId, candidateRunId)
      .then(setComparison)
      .catch((caught: unknown) => setError(errorMessage(caught)));
  }, [baselineRunId, candidateRunId]);

  const runGroups = useMemo(() => {
    return runs.reduce<Record<string, RunSummary[]>>((groups, run) => {
      groups[run.phase] ??= [];
      groups[run.phase]?.push(run);
      return groups;
    }, {});
  }, [runs]);

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <h1>ShipShape Audit Viewer</h1>
          <p>{runs.length} indexed runs</p>
        </div>
        <div className="status-strip">
          <SummaryPill label="completed" count={runs.filter((run) => run.status === 'completed').length} />
          <SummaryPill label="incomplete" count={runs.filter((run) => run.status === 'incomplete').length} />
          <SummaryPill label="findings pending" count={runs.filter((run) => run.llm_status === 'pending').length} />
        </div>
      </header>

      {runs.length > 0 ? <AuditGate runs={runs} /> : null}
      {error ? <div className="alert">{error}</div> : null}
      {loading ? <div className="loading">Loading audit index...</div> : null}

      <section className="layout">
        <aside className="run-list" aria-label="Audit runs">
          {Object.entries(runGroups).map(([phase, phaseRuns]) => (
            <section className="run-phase" key={phase}>
              <h2>{phase}</h2>
              {phaseRuns.map((run) => (
                <button
                  className={`run-row ${run.run_id === selectedRunId ? 'is-active' : ''}`}
                  key={run.run_id}
                  onClick={() => setSelectedRunId(run.run_id)}
                  type="button"
                >
                  <span className={`status-dot status-${run.status}`} aria-hidden="true" />
                  <span>
                    <strong>{run.category}</strong>
                    <small>{run.suite} · {shortSha(run.git_sha)} · {formatDate(run.created_at)}</small>
                  </span>
                </button>
              ))}
            </section>
          ))}
        </aside>

        <section className="detail-pane">
          {selectedRun ? <RunDetailView run={selectedRun} /> : <EmptyState />}
        </section>

        <aside className="compare-pane" aria-label="Run comparison">
          <h2>Compare Runs</h2>
          <label>
            Baseline
            <select value={baselineRunId} onChange={(event) => setBaselineRunId(event.target.value)}>
              {runs.map((run) => <option key={run.run_id} value={run.run_id}>{run.phase} · {run.category} · {shortSha(run.git_sha)}</option>)}
            </select>
          </label>
          <label>
            Candidate
            <select value={candidateRunId} onChange={(event) => setCandidateRunId(event.target.value)}>
              {runs.map((run) => <option key={run.run_id} value={run.run_id}>{run.phase} · {run.category} · {shortSha(run.git_sha)}</option>)}
            </select>
          </label>
          {comparison ? <ComparisonView comparison={comparison} /> : <p className="muted">Select two different runs.</p>}
        </aside>
      </section>
    </main>
  );
}

function RunDetailView({ run }: { run: RunDetail }) {
  return (
    <>
      <section className="run-header">
        <div>
          <h2>{run.category}</h2>
          <p>{run.run_id}</p>
        </div>
        <div className="run-meta">
          <Badge value={run.status} />
          <Badge value={`LLM ${run.llm_status}`} />
          {run.pins.map((pin) => <Badge key={pin} value={pin} />)}
        </div>
      </section>

      <section className="metrics-grid">
        {run.suites.map((suite) => (
          <div className="metric-block" key={suite.suite}>
            <span>{suite.suite}</span>
            <strong>{suite.status}</strong>
            <small>{suite.metric_count} metrics · {suite.artifact_count} artifacts</small>
          </div>
        ))}
        <div className="metric-block">
          <span>Commit</span>
          <strong>{shortSha(run.git_sha)}</strong>
          <small>{run.branch ?? 'unknown branch'}</small>
        </div>
        <div className="metric-block">
          <span>Contract</span>
          <strong>{shortSha(run.audit_contract_hash)}</strong>
          <small>{formatDate(run.created_at)}</small>
        </div>
      </section>

      <section className="content-band">
        <h3>Audit Deliverable</h3>
        <AuditDeliverableTable category={run.category} rows={run.requirement_rows} />
      </section>

      <section className="content-band two-column">
        <div>
          <h3>Artifacts</h3>
          <ArtifactList artifacts={run.artifacts} />
        </div>
        <div>
          <h3>Findings</h3>
          <FindingsList findings={run.findings} llmStatus={run.llm_status} />
        </div>
      </section>
    </>
  );
}

function AuditGate({ runs }: { runs: RunSummary[] }) {
  const complete = runs.filter((run) => run.status === 'completed').length;
  const incomplete = runs.length - complete;
  const status = incomplete === 0 ? 'PASS' : 'BLOCKED';
  return (
    <section className={`gate-strip gate-${status.toLowerCase()}`}>
      <strong>Audit gate {status}</strong>
      <span>{complete}/{runs.length} PRD categories complete</span>
      {incomplete > 0 ? <span>{incomplete} category result(s) still incomplete or failed</span> : null}
    </section>
  );
}

function AuditDeliverableTable({ category, rows }: { category: string; rows: RequirementRow[] }) {
  const deliverableRows = buildDeliverableRows(category, rows);
  return (
    <div className="table-wrap">
      <h4>{title(category)}</h4>
      <table>
        <thead>
          <tr>
            <th>Metric</th>
            <th>Status</th>
            <th>Your Baseline</th>
          </tr>
        </thead>
        <tbody>
          {deliverableRows.map((row) => (
            <tr key={`${category}:${row.label}`} className={row.status === 'incomplete' ? 'row-incomplete' : ''}>
              <td>{row.label}</td>
              <td><StatusMark status={row.status} /></td>
              <td className="value-cell">{row.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatusMark({ status }: { status: 'complete' | 'incomplete' }) {
  return <span className={`field-status field-status-${status}`}>{status}</span>;
}

interface DeliverableRow {
  label: string;
  status: 'complete' | 'incomplete';
  value: string;
}

type RequirementMap = Map<string, RequirementRow>;

function buildDeliverableRows(category: string, rows: RequirementRow[]): DeliverableRow[] {
  const rowMap = new Map(rows.map((row) => [row.field, row]));
  const values = Object.fromEntries(
    rows
      .filter((row) => row.status === 'complete')
      .map((row) => [row.field, row.value])
  );

  if (category === 'type_safety') return metricRows(rowMap, values, [
    ['Total any types', ['total_any_types'], () => numberOrMissing(values.total_any_types)],
    ['Total type assertions (as)', ['total_type_assertions_using_as'], () => numberOrMissing(values.total_type_assertions_using_as ?? values.total_type_assertions)],
    ['Total non-null assertions (!)', ['total_non_null_assertions'], () => numberOrMissing(values.total_non_null_assertions)],
    ['Total @ts-ignore / @ts-expect-error', ['total_ts_ignore_and_ts_expect_error'], () => numberOrMissing(values.total_ts_ignore_and_ts_expect_error)],
    ['Strict mode enabled?', ['strict_mode_enabled'], () => yesNo(values.strict_mode_enabled)],
    ['Strict mode error count (if disabled)', ['strict_mode_error_count_when_disabled'], () => numberOrMissing(values.strict_mode_error_count_when_disabled)],
    ['Top 5 violation-dense files', ['top_5_violation_dense_files'], () => formatTopFiles(values.top_5_violation_dense_files)],
  ]);

  if (category === 'bundle_size') return metricRows(rowMap, values, [
    ['Total production bundle size', ['total_production_bundle_size_kb'], () => formatKbValue(values.total_production_bundle_size_kb)],
    ['Largest chunk', ['largest_chunk_name_and_size'], () => formatLargestChunk(values.largest_chunk_name_and_size)],
    ['Number of chunks', ['chunk_count'], () => numberOrMissing(values.chunk_count)],
    ['Top 3 largest dependencies', ['top_3_largest_dependencies'], () => formatDependencies(values.top_3_largest_dependencies)],
    ['Unused dependencies identified', ['unused_dependencies_identified'], () => formatList(values.unused_dependencies_identified)],
  ]);

  if (category === 'api_response_time') {
    const endpoints = arrayValue(values.selected_5_endpoints);
    const fallbackEndpoints = uniqueKeys(values.p50_ms, values.p95_ms, values.p99_ms);
    const selectedEndpoints = endpoints.length > 0 ? endpoints : fallbackEndpoints;
    const displayEndpoints = selectedEndpoints.length > 0 ? selectedEndpoints : numberedMissingRows(5);
    return displayEndpoints.map((endpoint, index) => {
      const complete = selectedEndpoints.length > 0 && rowStatus(rowMap, ['p50_ms', 'p95_ms', 'p99_ms']) === 'complete';
      return {
        label: selectedEndpoints.length > 0 ? `${index + 1}. ${endpoint}` : endpoint,
        status: complete ? 'complete' : 'incomplete',
        value: complete
          ? `P50 ${formatMs(recordValue(values.p50_ms, endpoint))}\nP95 ${formatMs(recordValue(values.p95_ms, endpoint))}\nP99 ${formatMs(recordValue(values.p99_ms, endpoint))}`
          : missingReason(rowMap, ['selected_5_endpoints', 'p50_ms', 'p95_ms', 'p99_ms']),
      };
    });
  }

  if (category === 'database_query_efficiency') {
    const flows = arrayValue(values.required_5_user_flows);
    const selectedFlows = flows.length > 0
      ? flows
      : ['load main page', 'view a document', 'list issues', 'load sprint board', 'search content'];
    return selectedFlows.map((flow) => {
      const status = rowStatus(rowMap, ['total_queries_per_flow', 'slowest_query_time_ms', 'n_plus_one_detected']);
      return {
        label: databaseFlowLabel(flow),
        status,
        value: status === 'complete'
          ? `Total queries: ${numberOrMissing(recordValue(values.total_queries_per_flow, flow))}\nSlowest query: ${formatMs(recordValue(values.slowest_query_time_ms, flow))}\nN+1 detected: ${yesNo(recordValue(values.n_plus_one_detected, flow))}`
          : missingReason(rowMap, ['total_queries_per_flow', 'slowest_query_time_ms', 'n_plus_one_detected']),
      };
    });
  }

  if (category === 'test_coverage_quality') return metricRows(rowMap, values, [
    ['Total tests', ['total_tests'], () => numberOrMissing(values.total_tests)],
    ['Pass / Fail / Flaky', ['pass_count', 'fail_count', 'flaky_count'], () => `${numberOrMissing(values.pass_count)} / ${numberOrMissing(values.fail_count)} / ${numberOrMissing(values.flaky_count)}`],
    ['Suite runtime', ['suite_runtime_seconds'], () => formatSeconds(values.suite_runtime_seconds)],
    ['Critical flows with zero coverage', ['critical_flows_with_zero_coverage'], () => formatList(values.critical_flows_with_zero_coverage)],
    ['Code coverage % (if measured)', ['line_coverage_percent_per_package', 'branch_coverage_percent_per_package'], () => formatCoverage(values.line_coverage_percent_per_package, values.branch_coverage_percent_per_package)],
  ]);

  if (category === 'runtime_error_edge_case') return metricRows(rowMap, values, [
    ['Console errors during normal usage', ['console_errors_during_normal_usage'], () => numberOrMissing(values.console_errors_during_normal_usage)],
    ['Unhandled promise rejections (server)', ['server_unhandled_promise_rejections'], () => numberOrMissing(values.server_unhandled_promise_rejections)],
    ['Network disconnect recovery', ['network_disconnect_recovery_status'], () => textOrMissing(values.network_disconnect_recovery_status)],
    ['Missing error boundaries', ['missing_error_boundaries'], () => formatList(values.missing_error_boundaries)],
    ['Silent failures identified', ['silent_failures_with_reproduction_steps'], () => formatFindings(values.silent_failures_with_reproduction_steps)],
  ]);

  if (category === 'accessibility_compliance') return metricRows(rowMap, values, [
    ['Lighthouse accessibility score (per page)', ['lighthouse_accessibility_score_per_page'], () => formatRecord(values.lighthouse_accessibility_score_per_page, (score) => numberOrMissing(score))],
    ['Total Critical/Serious violations', ['total_critical_and_serious_violations'], () => numberOrMissing(values.total_critical_and_serious_violations)],
    ['Keyboard navigation completeness', ['keyboard_navigation_completeness'], () => textOrMissing(values.keyboard_navigation_completeness)],
    ['Color contrast failures', ['color_contrast_failure_count'], () => numberOrMissing(values.color_contrast_failure_count)],
    ['Missing ARIA labels or roles', ['missing_aria_labels_or_roles_with_locations'], () => formatFindings(values.missing_aria_labels_or_roles_with_locations)],
  ]);

  if (category === 'security_audit') return metricRows(rowMap, values, [
    ['Security probe tool', ['security_probe_runnable'], () => values.security_probe_runnable === true ? 'Runnable: Yes' : 'Runnable: MISSING'],
    ['Auth/session vulnerabilities found', ['auth_session_vulnerabilities'], () => formatFindings(values.auth_session_vulnerabilities)],
    ['WebSocket validation failures', ['websocket_validation_failures'], () => formatFindings(values.websocket_validation_failures)],
    ['Input sanitization failures', ['input_sanitization_failures'], () => formatFindings(values.input_sanitization_failures)],
    ['High/Critical CVEs in dependencies', ['high_and_critical_dependency_cves'], () => formatCves(values.high_and_critical_dependency_cves, values.high_and_critical_dependency_cve_list)],
    ['CORS/CSP misconfiguration', ['cors_csp_misconfiguration_status'], () => formatCorsCsp(values.cors_csp_misconfiguration_status)],
    ['Secrets exposure risk', ['secrets_exposure_risk_status'], () => formatSecretRisk(values.secrets_exposure_risk_status, values.secrets_exposure_risk_details)],
    ['Rate limiting absent on endpoints', ['endpoints_missing_rate_limiting'], () => formatList(values.endpoints_missing_rate_limiting)],
    ['Verbose error leakage', ['verbose_error_leakage_status'], () => formatVerboseError(values.verbose_error_leakage_status)],
  ]);

  return rows.map((row) => ({
    label: row.field,
    status: row.status,
    value: row.status === 'complete' ? formatCellValue(row.value) : row.missing_reason ?? 'MISSING',
  }));
}

function metricRows(
  rowMap: RequirementMap,
  _values: Record<string, unknown>,
  definitions: Array<[string, string[], () => string]>
): DeliverableRow[] {
  return definitions.map(([label, fields, formatter]) => {
    const status = rowStatus(rowMap, fields);
    return {
      label,
      status,
      value: status === 'complete' ? formatter() : missingReason(rowMap, fields),
    };
  });
}

function rowStatus(rowMap: RequirementMap, fields: string[]): 'complete' | 'incomplete' {
  return fields.every((field) => rowMap.get(field)?.status === 'complete') ? 'complete' : 'incomplete';
}

function missingReason(rowMap: RequirementMap, fields: string[]): string {
  const reasons = fields.flatMap((field) => {
    const row = rowMap.get(field);
    return row?.status === 'complete' ? [] : [row?.missing_reason || 'Required value missing.'];
  });
  return Array.from(new Set(reasons)).join('\n') || 'MISSING';
}

function ArtifactList({ artifacts }: { artifacts: Artifact[] }) {
  if (artifacts.length === 0) return <p className="muted">No artifacts indexed.</p>;
  return (
    <ul className="artifact-list">
      {artifacts.map((artifact) => (
        <li key={artifact.path}>
          <span>{artifact.path}</span>
          <small>{artifact.retention_class} · {artifact.redaction_status} · {formatBytes(artifact.size_bytes)}</small>
          {artifact.s3_uri ? <code>{artifact.s3_uri}</code> : <code>{artifact.local_path}</code>}
        </li>
      ))}
    </ul>
  );
}

function FindingsList({ findings, llmStatus }: { findings: Finding[]; llmStatus: string }) {
  if (findings.length === 0) return <p className="muted">Finding synthesis status: {llmStatus}</p>;
  return (
    <ol className="finding-list">
      {findings.map((finding) => (
        <li key={finding.finding_id ?? finding.id}>
          <strong>{finding.rank}. {finding.title}</strong>
          <span>{finding.severity}</span>
          <p>{finding.summary}</p>
        </li>
      ))}
    </ol>
  );
}

function ComparisonView({ comparison }: { comparison: RunComparison }) {
  return (
    <div className="comparison">
      <Badge value={comparison.overall_status} />
      {comparison.suites.map((suite) => (
        <section key={suite.suite}>
          <h3>{suite.suite}</h3>
          <Badge value={suite.status} />
          {suite.differences.length === 0 ? (
            <p className="muted">Comparable fields match.</p>
          ) : (
            <ul>
              {suite.differences.map((difference) => (
                <li key={difference.field}>
                  <strong>{difference.field}</strong>
                  <small>{difference.reason}</small>
                </li>
              ))}
            </ul>
          )}
        </section>
      ))}
    </div>
  );
}

function SummaryPill({ label, count }: { label: string; count: number }) {
  return <span className="summary-pill"><strong>{count}</strong>{label}</span>;
}

function Badge({ value }: { value: string }) {
  return <span className={`badge badge-${value.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`}>{value}</span>;
}

function EmptyState() {
  return <div className="empty-state">No run selected.</div>;
}

function numberOrMissing(value: unknown): string {
  return value === null || value === undefined || value === '' ? 'MISSING' : String(value);
}

function textOrMissing(value: unknown): string {
  return value === null || value === undefined || value === '' ? 'MISSING' : String(value);
}

function yesNo(value: unknown): string {
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  return textOrMissing(value);
}

function formatMs(value: unknown): string {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value}ms`;
}

function formatSeconds(value: unknown): string {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value}s`;
}

function formatKbValue(value: unknown): string {
  return value === null || value === undefined || value === '' ? 'MISSING' : `${value} KB`;
}

function formatLargestChunk(value: unknown): string {
  const chunk = objectValue(value);
  if (!chunk) return 'MISSING';
  const gzip = chunk.gzip_kb === null || chunk.gzip_kb === undefined ? '' : `, gzip ${chunk.gzip_kb} KB`;
  return `${textOrMissing(chunk.name)} (${numberOrMissing(chunk.size_kb)} KB${gzip})`;
}

function formatTopFiles(value: unknown): string {
  return formatList(value, (item) => {
    const file = objectValue(item);
    return file ? `${textOrMissing(file.file)} (${numberOrMissing(file.total)} violations)` : String(item);
  });
}

function formatDependencies(value: unknown): string {
  return formatList(value, (item) => {
    const dependency = objectValue(item);
    return dependency
      ? `${textOrMissing(dependency.name)} (${numberOrMissing(dependency.bundled_size_kb ?? dependency.installed_size_kb)} KB)`
      : String(item);
  });
}

function formatList(value: unknown, formatter: (item: unknown) => string = (item) => String(item)): string {
  if (value === null || value === undefined) return 'MISSING';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None';
    return value.map(formatter).join('\n');
  }
  if (typeof value === 'object') return formatRecord(value);
  return String(value);
}

function formatRecord(value: unknown, formatter: (item: unknown) => string = formatCellValue): string {
  const record = objectValue(value);
  if (!record) return value === null || value === undefined ? 'MISSING' : String(value);
  const entries = Object.entries(record);
  if (entries.length === 0) return 'None';
  return entries.map(([key, nested]) => `${key}: ${formatter(nested)}`).join('\n');
}

function formatCoverage(lineCoverage: unknown, branchCoverage: unknown): string {
  if (!lineCoverage && !branchCoverage) return 'MISSING';
  const line = objectValue(lineCoverage) ?? {};
  const branch = objectValue(branchCoverage) ?? {};
  return [
    `line web: ${formatPercent(line.web)} / api: ${formatPercent(line.api)}`,
    `branch web: ${formatPercent(branch.web)} / api: ${formatPercent(branch.api)}`,
  ].join('\n');
}

function formatPercent(value: unknown): string {
  return value === null || value === undefined ? 'MISSING' : `${value}%`;
}

function formatFindings(value: unknown): string {
  if (Array.isArray(value)) {
    if (value.length === 0) return 'None';
    const shown = value.slice(0, 10).map(formatFinding);
    if (value.length > 10) shown.push(`+${value.length - 10} more in artifact`);
    return shown.join('\n');
  }
  return formatList(value, formatFinding);
}

function formatFinding(value: unknown): string {
  const item = objectValue(value);
  if (!item) return String(value);
  const label = item.title || item.id || item.area || item.route || item.type || 'finding';
  const severity = item.severity || item.impact;
  const steps = Array.isArray(item.reproduction_steps) && item.reproduction_steps.length > 0
    ? ` (${item.reproduction_steps.join('; ')})`
    : '';
  return `${severity ? `${severity}: ` : ''}${label}${steps}`;
}

function formatCves(count: unknown, cves: unknown): string {
  const details = formatList(cves, (item) => {
    const cve = objectValue(item);
    return cve ? `${textOrMissing(cve.severity)}: ${textOrMissing(cve.name)}` : String(item);
  });
  return `${numberOrMissing(count)}${details === 'None' || details === 'MISSING' ? '' : `\n${details}`}`;
}

function formatCorsCsp(value: unknown): string {
  const status = objectValue(value);
  if (!status) return 'MISSING';
  const misconfigured = status.csp_present === false;
  return `${misconfigured ? 'Yes' : 'No'}: ${formatRecord(status).replace(/\n/g, ', ')}`;
}

function formatSecretRisk(status: unknown, details: unknown): string {
  if (!status) return 'MISSING';
  const exposed = !/^no_/i.test(String(status));
  const findings = formatFindings(details);
  return `${exposed ? 'Yes' : 'No'}: ${status}${findings === 'None' || findings === 'MISSING' ? '' : `\n${findings}`}`;
}

function formatVerboseError(status: unknown): string {
  if (!status) return 'MISSING';
  const normalized = String(status).toLowerCase();
  const leaked = /^(no_|not_|none)/.test(normalized) ? false : /fail|leak|yes|detected/.test(normalized);
  return `${leaked ? 'Yes' : 'No'}: ${status}`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'MISSING';
  if (typeof value === 'boolean') return yesNo(value);
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  if (Array.isArray(value)) return formatList(value);
  return JSON.stringify(value);
}

function uniqueKeys(...records: unknown[]): string[] {
  return Array.from(new Set(records.flatMap((record) =>
    record && typeof record === 'object' && !Array.isArray(record) ? Object.keys(record) : []
  )));
}

function numberedMissingRows(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${index + 1}. MISSING`);
}

function recordValue(record: unknown, key: unknown): unknown {
  const value = objectValue(record);
  if (!value) return undefined;
  const textKey = String(key);
  if (Object.hasOwn(value, textKey)) return value[textKey];
  const found = Object.keys(value).find((item) => item.toLowerCase() === textKey.toLowerCase());
  return found ? value[found] : undefined;
}

function databaseFlowLabel(value: unknown): string {
  const labels: Record<string, string> = {
    'load main page': 'Load main page',
    'view a document': 'View a document',
    'list issues': 'List issues',
    'load sprint board': 'Load sprint board',
    'search content': 'Search content',
  };
  return labels[String(value).toLowerCase()] || String(value);
}

function arrayValue(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function title(value: string): string {
  return value.split('_').map((part) => part[0]?.toUpperCase() + part.slice(1)).join(' ');
}

function shortSha(value: string | null | undefined): string {
  return value ? value.slice(0, 8) : 'unknown';
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString();
}

function formatBytes(value: number | null | undefined): string {
  if (!value && value !== 0) return 'unknown size';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 102.4) / 10} KB`;
  return `${Math.round(value / 1024 / 102.4) / 10} MB`;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
