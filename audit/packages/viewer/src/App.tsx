import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { fetchLauncherCommits, fetchRun, fetchRunLauncherConfig, fetchRuns, triggerAuditRun } from './api';
import {
  AuditRunLauncherConfig,
  Finding,
  GitLabCommitSummary,
  RequirementRow,
  RunDetail,
  RunSummary,
  TriggeredAuditRun,
} from './types';

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string>('');
  const [selectedRun, setSelectedRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchRuns()
      .then((items) => {
        const orderedRuns = sortRunsForViewer(items);
        setRuns(orderedRuns);
        const firstRun = orderedRuns[0]?.run_id ?? '';
        setSelectedRunId(firstRun);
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

  const latestCategoryRuns = useMemo(() => latestRunsByCategory(runs), [runs]);

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <h1>ShipShape Audit Viewer</h1>
        </div>
        <div className="status-strip">
          <SummaryPill label="completed" count={latestCategoryRuns.filter((run) => run.status === 'completed').length} />
          <SummaryPill label="incomplete" count={latestCategoryRuns.filter((run) => run.status === 'incomplete').length} />
        </div>
      </header>

      {error ? <div className="alert">{error}</div> : null}
      {loading ? <div className="loading">Loading audit index...</div> : null}

      <section className="layout">
        <aside className="run-list" aria-label="Audit runs">
          <RunAuditLauncher />

          <section className="run-section">
            <h2>Categories</h2>
            {latestCategoryRuns.map((run) => (
              <button
                className={`run-row ${run.run_id === selectedRunId ? 'is-active' : ''}`}
                key={run.run_id}
                onClick={() => setSelectedRunId(run.run_id)}
                type="button"
              >
                <span className={`status-dot status-${run.status}`} aria-hidden="true" />
                <span>
                  <strong>{categoryLabel(run.category)}</strong>
                  <small>{run.status} · {formatDate(run.created_at)}</small>
                </span>
              </button>
            ))}
          </section>
        </aside>

        <section className="detail-pane">
          {selectedRun ? <RunDetailView run={selectedRun} /> : <EmptyState />}
        </section>
      </section>
    </main>
  );
}

function RunAuditLauncher() {
  const [config, setConfig] = useState<AuditRunLauncherConfig | null>(null);
  const [commits, setCommits] = useState<GitLabCommitSummary[]>([]);
  const [targetRef, setTargetRef] = useState('');
  const [suites, setSuites] = useState('all');
  const [launcherError, setLauncherError] = useState<string | null>(null);
  const [isLoadingCommits, setIsLoadingCommits] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [triggeredRun, setTriggeredRun] = useState<TriggeredAuditRun | null>(null);

  useEffect(() => {
    let canceled = false;
    fetchRunLauncherConfig()
      .then((nextConfig) => {
        if (canceled) return;
        setConfig(nextConfig);
        setTargetRef(nextConfig.defaultTargetRef ?? '');
        setSuites(nextConfig.defaultSuites);
      })
      .catch(() => {
        if (!canceled) setConfig(null);
      });
    return () => {
      canceled = true;
    };
  }, []);

  useEffect(() => {
    if (!config?.enabled) return;
    let canceled = false;
    setIsLoadingCommits(true);
    fetchLauncherCommits(config.defaultTargetRef ?? undefined)
      .then((items) => {
        if (canceled) return;
        setCommits(items);
        setTargetRef((current) =>
          !current || current === config.defaultTargetRef
            ? items[0]?.id || config.defaultTargetRef || ''
            : current
        );
      })
      .catch((caught: unknown) => {
        if (!canceled) setLauncherError(errorMessage(caught));
      })
      .finally(() => {
        if (!canceled) setIsLoadingCommits(false);
      });
    return () => {
      canceled = true;
    };
  }, [config]);

  if (!config?.enabled) {
    return null;
  }

  async function submitRun(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLauncherError(null);
    setTriggeredRun(null);
    setIsSubmitting(true);
    try {
      const run = await triggerAuditRun({ targetRef, suites });
      setTriggeredRun(run);
    } catch (caught: unknown) {
      setLauncherError(errorMessage(caught));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <section className="run-section run-launcher">
      <div className="section-heading-row">
        <h2>Run Audit</h2>
        <small>{config.pipelineRef}</small>
      </div>

      <form onSubmit={submitRun} className="launcher-form">
        <label>
          Commit
          <select
            value={commits.some((commit) => commit.id === targetRef) ? targetRef : ''}
            onChange={(event) => setTargetRef(event.target.value)}
            disabled={isLoadingCommits || commits.length === 0}
          >
            <option value="">{isLoadingCommits ? 'Loading commits...' : 'Custom ref'}</option>
            {commits.map((commit) => (
              <option key={commit.id} value={commit.id}>
                {commit.short_id} · {commit.title}
              </option>
            ))}
          </select>
        </label>

        <label>
          Ref or SHA
          <input
            value={targetRef}
            onChange={(event) => setTargetRef(event.target.value)}
            placeholder="commit SHA, branch, or tag"
            required
          />
        </label>

        <label>
          Suites
          <select value={suites} onChange={(event) => setSuites(event.target.value)}>
            <option value="all">All</option>
            <option value="core">Core</option>
            <option value="static,bundle">Static + Bundle</option>
            <option value="api,database">API + Database</option>
            <option value="tests">Tests</option>
            <option value="runtime,accessibility">Runtime + Accessibility</option>
            <option value="security">Security</option>
          </select>
        </label>

        <button type="submit" disabled={isSubmitting || !targetRef.trim()}>
          {isSubmitting ? 'Starting...' : 'Start Audit'}
        </button>
      </form>

      {launcherError ? <div className="alert inline-alert">{launcherError}</div> : null}
      {triggeredRun ? (
        <div className="launch-result">
          <strong>Pipeline #{triggeredRun.pipelineIid ?? triggeredRun.pipelineId}</strong>
          <span>{shortSha(triggeredRun.targetSha)} · {triggeredRun.suites}</span>
          {triggeredRun.webUrl ? <a href={triggeredRun.webUrl} target="_blank" rel="noreferrer">Open pipeline</a> : null}
        </div>
      ) : null}
    </section>
  );
}

function RunDetailView({ run }: { run: RunDetail }) {
  return (
    <>
      <section className="run-header">
        <div>
          <h2>{categoryLabel(run.category)}</h2>
          <p>{run.status} · {formatDate(run.created_at)}</p>
        </div>
        <div className="run-meta">
          <Badge value={run.status} />
          {run.pins.map((pin) => <Badge key={pin} value={pin} />)}
        </div>
      </section>

      <section className="metrics-grid">
        <div className="metric-block">
          <span>Status</span>
          <strong>{run.status}</strong>
          <small>audit run</small>
        </div>
        <div className="metric-block">
          <span>Commit</span>
          <strong>{shortSha(run.git_sha)}</strong>
          <small>{run.branch || 'audit source bundle'}</small>
        </div>
        <div className="metric-block">
          <span>Suite</span>
          <strong>{run.suite}</strong>
          <small>{run.suites[0]?.metric_count ?? 0} measured values</small>
        </div>
        {categoryMetricBlocks(run).map((block) => (
          <div className="metric-block" key={block.label}>
            <span>{block.label}</span>
            <strong>{block.value}</strong>
            <small>{block.helper}</small>
          </div>
        ))}
      </section>

      <section className="content-band">
        <h3>Audit Deliverable</h3>
        <AuditDeliverableTable category={run.category} rows={run.requirement_rows} />
      </section>

      <CompareRuns currentRun={run} />

      {run.findings.length > 0 ? (
        <section className="content-band">
          <h3>Findings</h3>
          <FindingsList findings={run.findings} llmStatus={run.llm_status} />
        </section>
      ) : null}
    </>
  );
}

function categoryMetricBlocks(run: RunDetail): Array<{ label: string; value: string; helper: string }> {
  if (run.category !== 'bundle_size') return [];

  const values = valuesFromRequirementRows(run.requirement_rows);
  const largestChunk = objectValue(values.largest_chunk_name_and_size);
  return [
    {
      label: 'Total bundle',
      value: formatKbValue(values.total_production_bundle_size_kb),
      helper: 'web JS + CSS output',
    },
    {
      label: 'Initial load',
      value: formatKbWithGzip(values.initial_page_load_bundle_size_kb, values.initial_page_load_bundle_gzip_kb),
      helper: 'entry JS + linked CSS',
    },
    {
      label: 'Largest chunk',
      value: formatKbValue(largestChunk?.size_kb),
      helper: String(largestChunk?.name ?? 'emitted JS chunk'),
    },
  ];
}

function valuesFromRequirementRows(rows: RequirementRow[]): Record<string, unknown> {
  return Object.fromEntries(
    rows
      .filter((row) => row.status === 'complete')
      .map((row) => [row.field, row.value])
  );
}

function CompareRuns({ currentRun }: { currentRun: RunDetail }) {
  const [categoryRuns, setCategoryRuns] = useState<RunSummary[]>([]);
  const [leftRunId, setLeftRunId] = useState(currentRun.run_id);
  const [rightRunId, setRightRunId] = useState('');
  const [leftRun, setLeftRun] = useState<RunDetail | null>(currentRun);
  const [rightRun, setRightRun] = useState<RunDetail | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);

  useEffect(() => {
    fetchRuns()
      .then((items) => {
        const sameCategory = sortRunsForViewer(items).filter((run) => run.category === currentRun.category);
        setCategoryRuns(sameCategory);
        setLeftRunId(currentRun.run_id);
        setRightRunId(sameCategory.find((run) => run.run_id !== currentRun.run_id)?.run_id ?? '');
      })
      .catch((caught: unknown) => setCompareError(errorMessage(caught)));
  }, [currentRun.category, currentRun.run_id]);

  useEffect(() => {
    setCompareError(null);
    setLeftRun(null);
    setRightRun(null);

    if (!leftRunId || !rightRunId || leftRunId === rightRunId) {
      setLeftRun(leftRunId === currentRun.run_id ? currentRun : null);
      return;
    }

    Promise.all([fetchRun(leftRunId), fetchRun(rightRunId)])
      .then(([left, right]) => {
        setLeftRun(left);
        setRightRun(right);
      })
      .catch((caught: unknown) => setCompareError(errorMessage(caught)));
  }, [currentRun, leftRunId, rightRunId]);

  return (
    <section className="content-band compare-band">
      <div className="section-heading-row">
        <h3>Compare Runs</h3>
        <small>{categoryLabel(currentRun.category)}</small>
      </div>

      {categoryRuns.length < 2 ? (
        <p className="muted">Run another audit for this category to compare results over time.</p>
      ) : (
        <>
          <div className="compare-controls">
            <label>
              Run A
              <select value={leftRunId} onChange={(event) => setLeftRunId(event.target.value)}>
                {categoryRuns.map((run) => <option key={run.run_id} value={run.run_id}>{runOptionLabel(run)}</option>)}
              </select>
            </label>
            <label>
              Run B
              <select value={rightRunId} onChange={(event) => setRightRunId(event.target.value)}>
                {categoryRuns.map((run) => <option key={run.run_id} value={run.run_id}>{runOptionLabel(run)}</option>)}
              </select>
            </label>
          </div>

          {compareError ? <div className="alert inline-alert">{compareError}</div> : null}
          {leftRun && rightRun && leftRun.run_id !== rightRun.run_id ? <RunComparisonTable leftRun={leftRun} rightRun={rightRun} /> : null}
        </>
      )}
    </section>
  );
}

function RunComparisonTable({ leftRun, rightRun }: { leftRun: RunDetail; rightRun: RunDetail }) {
  const leftRows = buildDeliverableRows(leftRun.category, leftRun.requirement_rows);
  const rightRows = buildDeliverableRows(rightRun.category, rightRun.requirement_rows);
  const labels = Array.from(new Set([...leftRows.map((row) => row.label), ...rightRows.map((row) => row.label)]));

  return (
    <div className="table-wrap compare-table">
      <table>
        <thead>
          <tr>
            <th>Metric</th>
            <th>{shortRunLabel(leftRun)}</th>
            <th>{shortRunLabel(rightRun)}</th>
            <th>Change</th>
          </tr>
        </thead>
        <tbody>
          {labels.map((label) => {
            const left = leftRows.find((row) => row.label === label);
            const right = rightRows.find((row) => row.label === label);
            const changed = comparisonChanged(left, right);
            return (
              <tr key={label} className={changed ? 'row-changed' : ''}>
                <td>{label}</td>
                <td className="value-cell">{left?.value ?? 'MISSING'}</td>
                <td className="value-cell">{right?.value ?? 'MISSING'}</td>
                <td><span className={`change-pill ${changed ? 'change-changed' : 'change-same'}`}>{comparisonChangeText(left, right)}</span></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function comparisonChanged(left: DeliverableRow | undefined, right: DeliverableRow | undefined): boolean {
  return left?.status !== right?.status || left?.value !== right?.value;
}

function comparisonChangeText(left: DeliverableRow | undefined, right: DeliverableRow | undefined): string {
  if (!comparisonChanged(left, right)) return 'same';

  const leftNumber = numberValue(left?.rawValue);
  const rightNumber = numberValue(right?.rawValue);
  if (leftNumber === null || rightNumber === null) return 'changed';

  const delta = rightNumber - leftNumber;
  const unit = right?.unit ?? left?.unit ?? '';
  const unitSuffix = unit ? ` ${unit}` : '';
  if (leftNumber === 0) return `${formatSignedNumber(delta)}${unitSuffix}`;

  const percent = (delta / leftNumber) * 100;
  return `${formatSignedNumber(percent)}% (${formatSignedNumber(delta)}${unitSuffix})`;
}

function AuditDeliverableTable({ category, rows }: { category: string; rows: RequirementRow[] }) {
  const deliverableRows = buildDeliverableRows(category, rows);
  return (
    <div className="table-wrap">
      <h4>{categoryLabel(category)}</h4>
      <table>
        <thead>
          <tr>
            <th>Metric</th>
            <th>Status</th>
            <th>Measured Value</th>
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
  rawValue?: unknown;
  unit?: string;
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
    ['Initial page load bundle size (JS + CSS)', ['initial_page_load_bundle_size_kb', 'initial_page_load_bundle_gzip_kb'], () => formatKbWithGzip(values.initial_page_load_bundle_size_kb, values.initial_page_load_bundle_gzip_kb), () => values.initial_page_load_bundle_size_kb, 'KB'],
    ['Initial page load JS size', ['initial_page_load_js_size_kb', 'initial_page_load_js_gzip_kb'], () => formatKbWithGzip(values.initial_page_load_js_size_kb, values.initial_page_load_js_gzip_kb), () => values.initial_page_load_js_size_kb, 'KB'],
    ['Largest chunk', ['largest_chunk_name_and_size'], () => formatLargestChunk(values.largest_chunk_name_and_size), () => objectValue(values.largest_chunk_name_and_size)?.size_kb, 'KB'],
    ['Number of chunks', ['chunk_count'], () => numberOrMissing(values.chunk_count), () => values.chunk_count],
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
    ['Total Critical/Serious violations', ['total_critical_and_serious_violations', 'total_critical_and_serious_rule_count'], () => `${numberOrMissing(values.total_critical_and_serious_violations)} node instances / ${numberOrMissing(values.total_critical_and_serious_rule_count)} rules`],
    ['Keyboard navigation completeness', ['keyboard_navigation_completeness'], () => textOrMissing(values.keyboard_navigation_completeness)],
    ['Keyboard reachability by route', ['keyboard_reachability_by_route'], () => formatRecord(values.keyboard_reachability_by_route)],
    ['Color contrast failures', ['color_contrast_failure_count'], () => numberOrMissing(values.color_contrast_failure_count)],
    ['Missing ARIA labels or roles', ['missing_aria_labels_or_roles_with_locations'], () => formatFindings(values.missing_aria_labels_or_roles_with_locations)],
    ['Axe violations by impact', ['axe_violations_by_impact'], () => formatRecord(values.axe_violations_by_impact)],
    ['Accessibility sample', ['accessibility_sample'], () => formatAccessibilitySample(values.accessibility_sample)],
    ['Screen reader manual test status', ['screen_reader_manual_test_status'], () => textOrMissing(values.screen_reader_manual_test_status)],
    ['Conformance claim status', ['conformance_claim_status'], () => textOrMissing(values.conformance_claim_status)],
  ]);

  if (category === 'security_audit') return metricRows(rowMap, values, [
    ['Security probe tool', ['security_probe_runnable'], () => values.security_probe_runnable === true ? 'Runnable: Yes' : 'Runnable: MISSING'],
    ['Manual review attestation', ['manual_review_attestation'], () => formatManualReviewAttestation(values.manual_review_attestation)],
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
  values: Record<string, unknown>,
  definitions: Array<[string, string[], () => string, (() => unknown)?, string?]>
): DeliverableRow[] {
  return definitions.map(([label, fields, formatter, rawValue, unit]) => {
    const status = rowStatus(rowMap, fields);
    return {
      label,
      status,
      value: status === 'complete' ? formatter() : missingReason(rowMap, fields),
      rawValue: status === 'complete' ? rawValue?.() ?? defaultRawValue(values, fields) : undefined,
      unit,
    };
  });
}

function defaultRawValue(values: Record<string, unknown>, fields: string[]): unknown {
  return fields.length === 1 ? values[fields[0]] : undefined;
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

function SummaryPill({ label, count }: { label: string; count: number }) {
  return <span className="summary-pill"><strong>{count}</strong>{label}</span>;
}

function Badge({ value }: { value: string }) {
  return <span className={`badge badge-${value.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`}>{value}</span>;
}

function EmptyState() {
  return <div className="empty-state">No run selected.</div>;
}

const categoryLabels: Record<string, string> = {
  type_safety: 'Category 1: Type Safety',
  bundle_size: 'Category 2: Bundle Size',
  api_response_time: 'Category 3: API Response Time',
  database_query_efficiency: 'Category 4: Database Query Efficiency',
  test_coverage_quality: 'Category 5: Test Coverage and Quality',
  runtime_error_edge_case: 'Category 6: Runtime Error and Edge Case Handling',
  accessibility_compliance: 'Category 7: Accessibility Compliance',
  security_audit: 'Category 8: Security Audit',
};

const categoryOrder = Object.keys(categoryLabels);

function categoryLabel(category: string): string {
  return categoryLabels[category] ?? title(category);
}

function categoryRank(category: string): number {
  const index = categoryOrder.indexOf(category);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

function sortRunsForViewer(items: RunSummary[]): RunSummary[] {
  return [...items].sort((left, right) => {
    const categoryOrderResult = categoryRank(left.category) - categoryRank(right.category);
    if (categoryOrderResult !== 0) return categoryOrderResult;

    return new Date(right.created_at).getTime() - new Date(left.created_at).getTime();
  });
}

function latestRunsByCategory(items: RunSummary[]): RunSummary[] {
  const seen = new Set<string>();
  const latest = [];
  for (const run of sortRunsForViewer(items)) {
    if (seen.has(run.category)) continue;
    seen.add(run.category);
    latest.push(run);
  }
  return latest;
}

function runOptionLabel(run: RunSummary): string {
  return `${shortSha(run.git_sha)} · ${formatDate(run.created_at)} · ${run.status}`;
}

function shortRunLabel(run: RunSummary): string {
  return `${shortSha(run.git_sha)} (${formatDate(run.created_at)})`;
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

function formatKbWithGzip(value: unknown, gzipValue: unknown): string {
  if (value === null || value === undefined || value === '') return 'MISSING';
  const gzip = gzipValue === null || gzipValue === undefined || gzipValue === '' ? '' : `, gzip ${gzipValue} KB`;
  return `${value} KB${gzip}`;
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

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function formatSignedNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  if (Object.is(rounded, -0)) return '0';
  return rounded > 0 ? `+${rounded}` : String(rounded);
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

function formatAccessibilitySample(value: unknown): string {
  const sample = objectValue(value);
  if (!sample) return 'MISSING';
  const routes = Array.isArray(sample.resolved_routes)
    ? sample.resolved_routes
      .map((item) => objectValue(item)?.route ?? objectValue(item)?.route_template)
      .filter(Boolean)
      .join(', ')
    : 'MISSING';
  return [
    `sample_hash: ${textOrMissing(sample.sample_hash)}`,
    `routes: ${routes || 'None'}`,
    `document_counts: ${formatRecord(sample.document_counts_by_type)}`,
  ].join('\n');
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
  const misconfigured = typeof status.misconfigured === 'boolean'
    ? status.misconfigured
    : status.csp_present === false;
  const summary = status.summary ? `: ${status.summary}` : '';
  return `${misconfigured ? 'Yes' : 'No'}${summary}\n${formatRecord(status)}`;
}

function formatSecretRisk(status: unknown, details: unknown): string {
  if (!status) return 'MISSING';
  const statusObject = objectValue(status);
  const statusText = statusObject ? textOrMissing(statusObject.status) : String(status);
  const exposed = statusObject
    ? Boolean(statusObject.exposure_risk)
    : !/^no_/i.test(String(status));
  const summary = statusObject?.summary ? `: ${statusObject.summary}` : '';
  const findings = formatFindings(details);
  return `${exposed ? 'Yes' : 'No'}: ${statusText}${summary}${findings === 'None' || findings === 'MISSING' ? '' : `\n${findings}`}`;
}

function formatVerboseError(status: unknown): string {
  if (!status) return 'MISSING';
  const statusObject = objectValue(status);
  if (statusObject) {
    const summary = statusObject.summary ? `: ${statusObject.summary}` : '';
    const examples = formatList(statusObject.examples);
    return `${statusObject.leakage_detected ? 'Yes' : 'No'}: ${textOrMissing(statusObject.status)}${summary}${examples === 'None' || examples === 'MISSING' ? '' : `\n${examples}`}`;
  }
  const normalized = String(status).toLowerCase();
  const leaked = /^(no_|not_|none)/.test(normalized) ? false : /fail|leak|yes|detected/.test(normalized);
  return `${leaked ? 'Yes' : 'No'}: ${status}`;
}

function formatManualReviewAttestation(value: unknown): string {
  const attestation = objectValue(value);
  if (!attestation) return 'MISSING';
  return [
    `status: ${textOrMissing(attestation.status)}`,
    `reviewed_by: ${textOrMissing(attestation.reviewed_by)}`,
    `reviewed_at: ${textOrMissing(attestation.reviewed_at)}`,
    `source_path: ${textOrMissing(attestation.source_path)}`,
  ].join('\n');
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

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
