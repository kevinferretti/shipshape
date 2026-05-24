import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  auditRoot,
  buildManifest,
  buildRunContext,
  categoryRequirementReport,
  createRun,
  describeError,
  ensureDir,
  getArg,
  hashString,
  percentile,
  repoRoot,
  writeJson,
  writeStandardRunFiles,
} from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'database';
const databaseUrl = process.env.DATABASE_URL || 'postgres://ship:ship_dev_password@localhost:5432/ship_dev';
const baseUrl = getArg('base-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const queryLogPath = path.resolve(
  getArg('query-log-path', process.env.AUDIT_DB_QUERY_LOG_HOST_PATH || path.join(auditRoot, 'tmp/db-query-events.ndjson'))
);
const nPlusOneThreshold = Number(getArg('n-plus-one-threshold', '5'));
const slowQueryThresholdMs = Number(getArg('slow-query-threshold-ms', '100'));
const explainTopPerFlow = Number(getArg('explain-top-per-flow', '1'));
const { runId, runDir, git } = await createRun(phase, suite);

const requiredFlows = [
  { name: 'load main page', route: '/my-week' },
  { name: 'view a document', route: '/documents/{wikiDocId}' },
  { name: 'list issues', route: '/issues' },
  { name: 'load sprint board', route: '/team/allocation' },
  { name: 'search content', route: '/api/search/mentions?q=project' },
];

class HttpClient {
  constructor(baseUrlValue) {
    this.baseUrl = baseUrlValue;
    this.cookies = new Map();
  }

  async get(pathname, headers = {}) {
    return this.request(pathname, { method: 'GET', headers });
  }

  async post(pathname, body, csrfToken = null, headers = {}) {
    return this.request(pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  async request(pathname, options) {
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      ...options,
      headers: {
        ...(options.headers || {}),
        cookie: this.cookieHeader(),
      },
    });
    this.storeCookies(response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean));
    const text = await response.text();
    let body = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text.slice(0, 200);
    }
    return { ok: response.ok, status: response.status, body };
  }

  storeCookies(setCookieHeaders) {
    for (const header of setCookieHeaders || []) {
      const [pair] = header.split(';');
      const [name, value] = pair.split('=');
      if (name && value) this.cookies.set(name.trim(), value.trim());
    }
  }

  cookieHeader() {
    return Array.from(this.cookies.entries()).map(([key, value]) => `${key}=${value}`).join('; ');
  }
}

let metrics;
let missing = [];

try {
  await prepareQueryLog(queryLogPath);

  const pg = await import('pg');
  const { Pool } = pg.default || pg;
  const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false });
  try {
    metrics = await runQueryAudit(pool);
  } finally {
    await pool.end();
  }
} catch (error) {
  missing.push(`Database query audit could not run: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: [],
    deliverable_values: {
      required_5_user_flows: [],
      total_queries_per_flow: {},
      slowest_query_time_ms: {},
      n_plus_one_detected: {},
    },
    query_events: [],
    explain_raw: [],
    query_fingerprint_summary: {},
  };
}

await writeJson(path.join(runDir, 'query-events.json'), metrics.query_events || []);
await writeJson(path.join(runDir, 'query-fingerprint-summary.json'), metrics.query_fingerprint_summary || {});
await writeJson(path.join(runDir, 'row-count-snapshot.json'), metrics.row_count_snapshot || {});
await writeJson(path.join(runDir, 'explain-raw.json'), metrics.explain_raw || []);

const manifest = await buildManifest({
  phase,
  suite,
  runId,
  git,
});
const runContext = await buildRunContext({
  selectedRoutes: requiredFlows.map((flow) => flow.route),
  includeEnvironment: true,
  includeMigrationHash: true,
  extra: {
    api_base_url: baseUrl,
    database_target: process.env.DATABASE_URL ? 'env:DATABASE_URL' : 'local_default',
    seed_dataset_checksum: metrics.seed_dataset?.checksum ?? null,
    row_count_snapshot: metrics.row_count_snapshot ?? null,
    query_logging_settings: metrics.query_logging_settings ?? {
      capture_mode: 'http-flow-api-pg-instrumentation',
      query_log_path: path.relative(repoRoot, queryLogPath).replaceAll(path.sep, '/'),
      audit_flow_header: 'x-ship-audit-flow-id',
      n_plus_one_repeated_fingerprint_threshold: nPlusOneThreshold,
      slow_query_threshold_ms: slowQueryThresholdMs,
      explain_top_queries_per_flow: explainTopPerFlow,
    },
    database_server_settings: metrics.database_server_settings ?? null,
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 && metrics.status === 'complete' ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('database_query_efficiency', missing.length === 0 ? metrics.status : 'incomplete', metrics.deliverable_values, [...(metrics.missing_fields || []), ...missing]),
  ],
};
const methodology = `# Database Query Audit Methodology

Command: \`node audit/scripts/db-query-audit.mjs --phase ${phase}\`

The suite logs into the real API, executes the required user flows as authenticated HTTP requests, and tags each flow with the \`x-ship-audit-flow-id\` header. When the API is started with \`AUDIT_DB_QUERY_LOG_PATH\`, the API-side PostgreSQL client records every query executed inside that flow, including duration, row count, request path, query fingerprint, and a transient parameter copy used only to rerun selected \`EXPLAIN ANALYZE\` statements.

The canonical audit host starts Docker Compose with \`docker-compose.audit.yml\`, which enables PostgreSQL statement logging and mounts \`audit/tmp/db-query-events.ndjson\` from the API container to the host. The durable audit artifacts retain sanitized normalized query events, fingerprint summaries, row-count snapshots, database logging settings, and selected \`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\` output. Raw captured parameters are not persisted as artifacts.

N+1 detection is based on repeated query fingerprints within a single flow. A fingerprint repeated at least ${nPlusOneThreshold} times in one flow is reported as an N+1 candidate. Missing-index candidates are inferred from selected EXPLAIN plans that contain sequential scans with filters or rows removed by filter.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Database query audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function runQueryAudit(pool) {
  const missingFields = [];
  const seedDataset = await collectSeedDataset(pool);
  const rowCountSnapshot = await collectRowCountSnapshot(pool);
  const databaseServerSettings = await collectDatabaseServerSettings(pool);
  const queryLoggingSettings = {
    capture_mode: 'http-flow-api-pg-instrumentation',
    postgres_log_statement: databaseServerSettings.log_statement,
    postgres_log_min_duration_statement: databaseServerSettings.log_min_duration_statement,
    query_log_path: path.relative(repoRoot, queryLogPath).replaceAll(path.sep, '/'),
    audit_flow_header: 'x-ship-audit-flow-id',
    n_plus_one_repeated_fingerprint_threshold: nPlusOneThreshold,
    slow_query_threshold_ms: slowQueryThresholdMs,
    explain_top_queries_per_flow: explainTopPerFlow,
  };

  const client = new HttpClient(baseUrl);
  await assertOk(await client.get('/health'), 'GET /health');
  await login(client);
  const flows = await buildHttpFlows(client);

  for (const flow of flows) {
    const flowId = `${runId}:${slug(flow.name)}`;
    for (let index = 0; index < flow.requests.length; index += 1) {
      const request = flow.requests[index];
      const response = await client.request(request.path, {
        method: request.method || 'GET',
        headers: {
          'x-ship-audit-flow-id': flowId,
          'x-ship-audit-request-id': `${flowId}:${index + 1}`,
        },
      });
      if (!response.ok) {
        missingFields.push(`${flow.name} request ${request.method || 'GET'} ${request.path} failed with HTTP ${response.status}`);
      }
    }
  }

  await delay(100);

  const rawEvents = await readQueryEvents(queryLogPath);
  const flowIds = new Map(flows.map((flow) => [`${runId}:${slug(flow.name)}`, flow]));
  const capturedEvents = rawEvents.filter((event) => flowIds.has(event.flow_id));
  if (capturedEvents.length === 0) {
    missingFields.push(`No API query events were captured. Start the API with AUDIT_DB_QUERY_LOG_PATH mounted to ${path.relative(repoRoot, queryLogPath).replaceAll(path.sep, '/')}.`);
  }

  const explainRaw = [];
  const flowSummaries = {};
  const fingerprintSummary = {};
  const missingIndexCandidates = [];

  for (const flow of flows) {
    const flowId = `${runId}:${slug(flow.name)}`;
    const events = capturedEvents.filter((event) => event.flow_id === flowId);
    const groups = groupByFingerprint(events);
    fingerprintSummary[flow.name] = groups.map(publicFingerprintGroup);

    const timings = events.map((event) => Number(event.duration_ms)).filter((value) => Number.isFinite(value));
    const slowestEvent = events.reduce((slowest, event) =>
      !slowest || Number(event.duration_ms) > Number(slowest.duration_ms) ? event : slowest,
    null);
    const nPlusOneCandidates = groups
      .filter((group) => group.count >= nPlusOneThreshold)
      .map(publicFingerprintGroup);

    const explainEvents = selectExplainEvents(events, explainTopPerFlow);
    for (const event of explainEvents) {
      const explainResult = await explainEvent(pool, flow.name, event);
      if (explainResult.missing) {
        missingFields.push(explainResult.missing);
        continue;
      }
      explainRaw.push(explainResult.item);
      missingIndexCandidates.push(...extractMissingIndexCandidates(flow.name, explainResult.item));
    }

    flowSummaries[flow.name] = {
      route: flow.route,
      capture_mode: 'http-flow-api-pg-instrumentation',
      executed_requests: flow.requests.map((request) => `${request.method || 'GET'} ${redactIdentifierString(request.path)}`),
      total_queries: events.length,
      slowest_query_time_ms: timings.length > 0 ? roundMs(Math.max(...timings)) : null,
      p95_query_time_ms: timings.length > 0 ? roundMs(percentile(timings, 95)) : null,
      n_plus_one_detected: nPlusOneCandidates.length > 0,
      n_plus_one_candidates: nPlusOneCandidates,
      slowest_query: slowestEvent ? publicEvent(slowestEvent) : null,
      slow_queries: events.filter((event) => Number(event.duration_ms) >= slowQueryThresholdMs).map(publicEvent),
      query_fingerprints: fingerprintSummary[flow.name],
    };
  }

  return {
    status: missingFields.length === 0 ? 'complete' : 'incomplete',
    missing_fields: missingFields,
    deliverable_values: {
      required_5_user_flows: flows.map((flow) => flow.name),
      total_queries_per_flow: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.total_queries])),
      slowest_query_time_ms: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.slowest_query_time_ms])),
      n_plus_one_detected: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.n_plus_one_detected])),
      query_fingerprint_summary: fingerprintSummary,
      missing_index_candidates: missingIndexCandidates,
      row_count_snapshot: rowCountSnapshot,
    },
    seed_dataset: seedDataset,
    row_count_snapshot: rowCountSnapshot,
    database_server_settings: databaseServerSettings,
    query_logging_settings: queryLoggingSettings,
    flows: flowSummaries,
    query_events: capturedEvents.map(publicEvent),
    query_fingerprint_summary: fingerprintSummary,
    explain_raw: explainRaw,
  };
}

async function login(client) {
  const email = getArg('email', process.env.AUDIT_EMAIL || 'dev@ship.local');
  const password = getArg('password', process.env.AUDIT_PASSWORD || 'admin123');
  const csrf = await client.get('/api/csrf-token');
  const token = csrf.body?.token;
  const response = await client.post('/api/auth/login', { email, password }, token);
  await assertOk(response, 'POST /api/auth/login');
}

async function buildHttpFlows(client) {
  const docs = await client.get('/api/documents?type=wiki');
  await assertOk(docs, 'GET /api/documents?type=wiki');
  if (!Array.isArray(docs.body) || docs.body.length === 0) {
    throw new Error('Could not discover a wiki document from /api/documents?type=wiki');
  }
  const wikiDocId = docs.body[0].id;

  return [
    {
      name: 'load main page',
      route: '/my-week',
      requests: [{ path: '/api/dashboard/my-week' }],
    },
    {
      name: 'view a document',
      route: '/documents/{wikiDocId}',
      requests: [{ path: `/api/documents/${wikiDocId}` }],
    },
    {
      name: 'list issues',
      route: '/issues',
      requests: [{ path: '/api/issues' }],
    },
    {
      name: 'load sprint board',
      route: '/team/allocation',
      requests: [
        { path: '/api/team/grid' },
        { path: '/api/team/projects' },
        { path: '/api/team/assignments' },
      ],
    },
    {
      name: 'search content',
      route: '/api/search/mentions?q=project',
      requests: [{ path: '/api/search/mentions?q=project' }],
    },
  ];
}

async function assertOk(response, label) {
  if (!response.ok) {
    throw new Error(`${label} failed with HTTP ${response.status}`);
  }
}

async function prepareQueryLog(filePath) {
  await ensureDir(path.dirname(filePath));
  await fsp.writeFile(filePath, '', 'utf8');
}

async function readQueryEvents(filePath) {
  let content = '';
  try {
    content = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  return content
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function collectSeedDataset(pool) {
  const snapshot = await collectRowCountSnapshot(pool);
  const samples = await pool.query(
    `SELECT document_type, MIN(id::text) AS sample_id
     FROM documents
     WHERE document_type IN ('wiki', 'issue', 'sprint', 'person') AND deleted_at IS NULL
     GROUP BY document_type
     ORDER BY document_type`
  );
  const checksum = hashString(JSON.stringify({ snapshot, samples: samples.rows }));
  const sampleHashes = samples.rows.map((row) => ({
    document_type: row.document_type,
    sample_id_hash: row.sample_id ? hashString(row.sample_id) : null,
  }));
  return {
    id: `audit-db-seed-${checksum.slice(0, 12)}`,
    checksum,
    counts: snapshot,
    samples: sampleHashes,
    minimums_met: snapshot.documents_total >= 500 && snapshot.issues >= 100 && snapshot.users >= 20 && snapshot.sprints >= 10,
  };
}

async function collectRowCountSnapshot(pool) {
  const result = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM documents WHERE deleted_at IS NULL) AS documents_total,
       (SELECT COUNT(*)::int FROM documents WHERE document_type = 'wiki' AND deleted_at IS NULL) AS wiki_documents,
       (SELECT COUNT(*)::int FROM documents WHERE document_type = 'issue' AND deleted_at IS NULL) AS issues,
       (SELECT COUNT(*)::int FROM documents WHERE document_type = 'sprint' AND deleted_at IS NULL) AS sprints,
       (SELECT COUNT(*)::int FROM documents WHERE document_type = 'person' AND deleted_at IS NULL) AS person_documents,
       (SELECT COUNT(*)::int FROM users) AS users,
       (SELECT COUNT(*)::int FROM workspace_memberships) AS workspace_memberships,
       (SELECT COUNT(*)::int FROM document_associations) AS document_associations`
  );
  return result.rows[0];
}

async function collectDatabaseServerSettings(pool) {
  const settings = {};
  for (const name of ['server_version', 'log_statement', 'log_min_duration_statement', 'shared_preload_libraries', 'track_io_timing']) {
    const result = await pool.query(`SHOW ${name}`);
    settings[name] = result.rows[0]?.[name] ?? null;
  }
  return settings;
}

function groupByFingerprint(events) {
  const groups = new Map();
  for (const event of events) {
    const key = event.fingerprint || fingerprintSql(event.query_text || '');
    const group = groups.get(key) || {
      fingerprint: key,
      count: 0,
      total_duration_ms: 0,
      max_duration_ms: 0,
      sample_query_text: redactSql(event.query_text || ''),
      sample_request_path: event.path ? redactIdentifierString(event.path) : null,
    };
    const duration = Number(event.duration_ms) || 0;
    group.count += 1;
    group.total_duration_ms += duration;
    group.max_duration_ms = Math.max(group.max_duration_ms, duration);
    groups.set(key, group);
  }
  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      total_duration_ms: roundMs(group.total_duration_ms),
      max_duration_ms: roundMs(group.max_duration_ms),
      avg_duration_ms: roundMs(group.total_duration_ms / group.count),
    }))
    .sort((a, b) => b.count - a.count || b.max_duration_ms - a.max_duration_ms);
}

function publicFingerprintGroup(group) {
  return {
    fingerprint: group.fingerprint,
    count: group.count,
    total_duration_ms: group.total_duration_ms,
    max_duration_ms: group.max_duration_ms,
    avg_duration_ms: group.avg_duration_ms,
    sample_request_path: group.sample_request_path,
    sample_query_text: group.sample_query_text,
  };
}

function selectExplainEvents(events, limit) {
  const selected = [];
  const seen = new Set();
  for (const event of [...events].sort((a, b) => Number(b.duration_ms) - Number(a.duration_ms))) {
    const fingerprint = event.fingerprint || fingerprintSql(event.query_text || '');
    if (seen.has(fingerprint)) continue;
    if (!isExplainableSelect(event.query_text)) continue;
    selected.push(event);
    seen.add(fingerprint);
    if (selected.length >= limit) break;
  }
  return selected;
}

async function explainEvent(pool, flowName, event) {
  if (!Array.isArray(event.params)) {
    return {
      missing: `${flowName} query "${event.fingerprint}" could not be explained because audit parameter capture was disabled.`,
    };
  }
  try {
    const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${event.query_text}`, event.params);
    const plan = result.rows[0]['QUERY PLAN'][0];
    const sanitizedPlan = sanitizePlan(plan);
    return {
      item: {
        flow: flowName,
        request_path: event.path ? redactIdentifierString(event.path) : null,
        fingerprint: event.fingerprint || fingerprintSql(event.query_text || ''),
        query_text: redactSql(event.query_text || ''),
        parameter_count: event.params.length,
        observed_duration_ms: roundMs(Number(event.duration_ms) || 0),
        execution_time_ms: plan['Execution Time'],
        plan: sanitizedPlan,
      },
    };
  } catch (error) {
    return {
      missing: `${flowName} query "${event.fingerprint}" EXPLAIN ANALYZE failed: ${String(error.message || error)}`,
    };
  }
}

function sanitizePlan(value) {
  if (Array.isArray(value)) return value.map(sanitizePlan);
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' ? redactPlanString(value) : value;
  }
  return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, sanitizePlan(nested)]));
}

function redactPlanString(value) {
  return redactIdentifierString(value)
    .replace(/'(?:''|[^'])*'/g, '?');
}

function extractMissingIndexCandidates(flowName, explainItem) {
  const candidates = [];
  walkPlan(explainItem.plan?.Plan, (node) => {
    const nodeType = node['Node Type'];
    if (nodeType !== 'Seq Scan') return;
    if (!node.Filter && !node['Rows Removed by Filter']) return;
    candidates.push({
      flow: flowName,
      relation: node['Relation Name'] || null,
      node_type: nodeType,
      filter: node.Filter || null,
      rows_removed_by_filter: node['Rows Removed by Filter'] ?? null,
      plan_rows: node['Plan Rows'] ?? null,
      actual_rows: node['Actual Rows'] ?? null,
      fingerprint: explainItem.fingerprint,
    });
  });
  return candidates;
}

function walkPlan(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const child of node.Plans || []) {
    walkPlan(child, visitor);
  }
}

function publicEvent(event) {
  return {
    timestamp: event.timestamp,
    flow_id: event.flow_id,
    request_id: event.request_id,
    method: event.method,
    path: event.path ? redactIdentifierString(event.path) : null,
    fingerprint: event.fingerprint || fingerprintSql(event.query_text || ''),
    query_text: redactSql(event.query_text || ''),
    parameter_count: Number(event.parameter_count) || 0,
    duration_ms: roundMs(Number(event.duration_ms) || 0),
    row_count: event.row_count ?? null,
    status: event.status || 'unknown',
    error: event.error || null,
  };
}

function isExplainableSelect(sql) {
  return /^\s*(select|with)\b/i.test(String(sql || ''));
}

function redactSql(sql) {
  return redactIdentifierString(String(sql || ''))
    .replace(/'(?:''|[^'])*'/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
}

function redactIdentifierString(value) {
  return String(value || '').replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>');
}

function fingerprintSql(sql) {
  return redactSql(sql)
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\$\d+/g, '?')
    .toLowerCase();
}

function slug(value) {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function roundMs(value) {
  return Math.round(Number(value) * 10) / 10;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
