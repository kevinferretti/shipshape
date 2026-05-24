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
  const requirementGroups = groupBy(run.requirement_rows, (row) => row.category);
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
        <h3>Requirement Tables</h3>
        {Object.entries(requirementGroups).map(([category, rows]) => (
          <RequirementTable key={category} category={category} rows={rows} />
        ))}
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

function RequirementTable({ category, rows }: { category: string; rows: RequirementRow[] }) {
  return (
    <div className="table-wrap">
      <h4>{category}</h4>
      <table>
        <thead>
          <tr>
            <th>Field</th>
            <th>Status</th>
            <th>Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.category}:${row.field}`} className={row.status === 'incomplete' ? 'row-incomplete' : ''}>
              <td>{row.field}</td>
              <td>{row.status}</td>
              <td>{row.status === 'complete' ? compactValue(row.value) : row.missing_reason}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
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

function groupBy<T>(items: T[], keyFor: (item: T) => string): Record<string, T[]> {
  return items.reduce<Record<string, T[]>>((groups, item) => {
    const key = keyFor(item);
    groups[key] ??= [];
    groups[key]?.push(item);
    return groups;
  }, {});
}

function compactValue(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  const json = JSON.stringify(value);
  return json.length > 120 ? `${json.slice(0, 117)}...` : json;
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
