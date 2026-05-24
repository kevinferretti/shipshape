import path from 'node:path';
import autocannon from 'autocannon';
import {
  buildManifest,
  buildRunContext,
  categoryRequirementReport,
  createRun,
  describeError,
  getArg,
  hashString,
  pathExists,
  percentile,
  readJson,
  repoRoot,
  writeJson,
  writeStandardRunFiles,
} from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'api';
const baseUrl = getArg('base-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
process.env.AUDIT_API_BASE_URL = baseUrl;
const email = getArg('email', process.env.AUDIT_EMAIL || 'dev@ship.local');
const password = getArg('password', process.env.AUDIT_PASSWORD || 'admin123');
const concurrencies = parseIntegerList(getArg('concurrency-levels', process.env.AUDIT_API_CONCURRENCY_LEVELS || '10,25,50'), 'concurrency-levels');
const requestsPerEndpoint = parsePositiveInteger(getArg('requests', process.env.AUDIT_API_REQUESTS || '50'), 'requests');
const repeats = parsePositiveInteger(getArg('repeats', process.env.AUDIT_API_REPEATS || '3'), 'repeats');
const warmupRequests = parseNonNegativeInteger(getArg('warmup-requests', process.env.AUDIT_API_WARMUP_REQUESTS || '5'), 'warmup-requests');
const timeoutSeconds = parsePositiveInteger(getArg('timeout-seconds', process.env.AUDIT_API_TIMEOUT_SECONDS || '30'), 'timeout-seconds');
const benchmarkTool = 'autocannon';
const benchmarkUserAgent = 'ship-audit-api-benchmark/autocannon';
const { runId, runDir, git } = await createRun(phase, suite);

class HttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }

  async get(pathname) {
    return this.request(pathname, { method: 'GET' });
  }

  async post(pathname, body, csrfToken = null) {
    return this.request(pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async request(pathname, options) {
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      ...options,
      headers: {
        'user-agent': benchmarkUserAgent,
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
let selectedEndpoints = [];
let seedDataset = null;
let authenticatedUser = null;

try {
  validateBenchmarkSettings();

  const client = new HttpClient(baseUrl);
  const health = await client.get('/health');
  if (!health.ok) throw new Error(`Health check failed with HTTP ${health.status}`);

  authenticatedUser = await login(client, email, password);
  seedDataset = await readLatestSeedDataset(phase);
  if (!seedDataset) {
    missing.push(`seed_dataset: no latest seed artifact found for phase "${phase}". Run pnpm audit:seed before pnpm audit:api.`);
  } else if (!seedDataset.minimums_met) {
    missing.push(`seed_dataset: latest seed artifact ${seedDataset.id || 'unknown'} did not meet required minimum data volume.`);
  }

  selectedEndpoints = await discoverEndpoints(client);
  metrics = await runBenchmarks(client, selectedEndpoints);
  missing.push(...metrics.benchmark_failures);
  metrics.status = missing.length === 0 ? 'complete' : 'incomplete';
  metrics.missing_fields = missing;
} catch (error) {
  missing.push(`API benchmark could not run against ${baseUrl}: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    benchmark_failures: missing,
    deliverable_values: {
      selected_5_endpoints: [],
      p50_ms: {},
      p95_ms: {},
      p99_ms: {},
    },
    raw_results: {
      benchmark_tool: benchmarkTool,
      runs: [],
      request_samples: [],
    },
  };
}

await writeJson(path.join(runDir, 'benchmark-raw.json'), metrics.raw_results || { benchmark_tool: benchmarkTool, runs: [], request_samples: [] });

const benchmarkSettings = {
  tool: benchmarkTool,
  base_url: baseUrl,
  concurrency_levels: concurrencies,
  requests_per_endpoint_per_concurrency: requestsPerEndpoint,
  repeated_iterations: repeats,
  warmup_requests: warmupRequests,
  timeout_seconds: timeoutSeconds,
  pipelining: 1,
  percentiles: [50, 95, 99],
};
const manifest = await buildManifest({
  phase,
  suite,
  runId,
  git,
});
const runContext = await buildRunContext({
  selectedEndpoints: selectedEndpoints.map((endpoint) => endpoint.label),
  benchmarkSettings,
  seedDataset,
  includeEnvironment: true,
  includeFeatureFlags: true,
  includeMigrationHash: true,
  extra: {
    api_base_url: baseUrl,
    benchmark_tool: benchmarkTool,
    selected_endpoint_paths: selectedEndpoints.map((endpoint) => ({
      label: endpoint.label,
      method: endpoint.method,
      path: endpoint.path,
      resource: endpoint.resource || null,
    })),
    database_target: seedDataset?.database_target ?? null,
    authenticated_user: authenticatedUser,
    error_policy: {
      non_2xx_marks_incomplete: true,
      transport_errors_mark_incomplete: true,
      mismatches_mark_incomplete: true,
    },
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('api_response_time', missing.length === 0 ? 'complete' : 'incomplete', metrics.deliverable_values, missing),
  ],
};
const methodology = `# API Benchmark Methodology

Command: \`node audit/scripts/api-benchmark.mjs --phase ${phase}\`

The script logs into the real API with local seed credentials, requires a latest seed artifact for the same phase, discovers a stable audit wiki document from \`GET /api/documents?type=wiki\`, and benchmarks 5 common-flow endpoints at 10, 25, and 50 concurrent connections using \`autocannon\`.

Each endpoint/concurrency pair runs ${repeats} iteration(s) of ${requestsPerEndpoint} request(s), with ${warmupRequests} warmup request(s) discarded before measurement. Percentiles are calculated from successful per-request latency samples. Any non-2xx response, transport error, timeout, or response mismatch marks the category incomplete instead of allowing fast failures to appear as performance wins.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`API benchmark complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function login(client, loginEmail, loginPassword) {
  const csrf = await client.get('/api/csrf-token');
  const token = csrf.body?.token;
  const res = await client.post('/api/auth/login', { email: loginEmail, password: loginPassword }, token);
  if (!res.ok) throw new Error(`Login failed with HTTP ${res.status}`);
  return authenticatedUserContext(res.body, loginEmail);
}

async function discoverEndpoints(client) {
  const docs = await client.get('/api/documents?type=wiki');
  if (!docs.ok || !Array.isArray(docs.body) || docs.body.length === 0) {
    throw new Error('Could not discover wiki document id from /api/documents?type=wiki');
  }
  const wikiDoc = selectBenchmarkWikiDocument(docs.body);
  return [
    { label: 'GET /api/dashboard/my-week', method: 'GET', path: '/api/dashboard/my-week' },
    { label: 'GET /api/documents?type=wiki', method: 'GET', path: '/api/documents?type=wiki' },
    {
      label: 'GET /api/documents/:id',
      method: 'GET',
      path: `/api/documents/${wikiDoc.id}`,
      resource: {
        document_id_hash: hashString(String(wikiDoc.id)),
        document_type: wikiDoc.document_type || 'wiki',
        title: wikiDoc.title || null,
        audit_seed: wikiDoc.properties?.audit_seed === true,
        updated_at: wikiDoc.updated_at || null,
      },
    },
    { label: 'GET /api/issues', method: 'GET', path: '/api/issues' },
    { label: 'GET /api/search/mentions?q=Audit', method: 'GET', path: '/api/search/mentions?q=Audit' },
  ];
}

async function runBenchmarks(client, endpoints) {
  const runs = [];
  const requestSamples = [];
  const summary = {};
  const failures = [];

  for (const endpoint of endpoints) {
    summary[endpoint.label] = {};
    for (const concurrency of concurrencies) {
      const perRepeat = [];
      const aggregateDurations = [];
      let totalRequests = 0;
      let successfulRequests = 0;
      let non2xx = 0;
      let errors = 0;
      let timeouts = 0;
      let mismatches = 0;
      const statusCodeCounts = {};

      for (let repeat = 1; repeat <= repeats; repeat += 1) {
        const run = await runAutocannon(client, endpoint, concurrency, repeat);
        runs.push(run.result);
        requestSamples.push(...run.samples);
        perRepeat.push(run.summary);

        totalRequests += run.summary.requests;
        successfulRequests += run.summary.successful_requests;
        non2xx += run.summary.non_2xx;
        errors += run.summary.errors;
        timeouts += run.summary.timeouts;
        mismatches += run.summary.mismatches;
        mergeStatusCodeCounts(statusCodeCounts, run.summary.status_code_counts);
        aggregateDurations.push(...run.samples.filter((sample) => sample.status >= 200 && sample.status < 300).map((sample) => sample.response_time_ms));
      }

      const data = {
        concurrency,
        repeats,
        requested_per_repeat: requestsPerEndpoint,
        requests: totalRequests,
        successful_requests: successfulRequests,
        non_2xx: non2xx,
        errors,
        timeouts,
        mismatches,
        status_code_counts: statusCodeCounts,
        p50_ms: round(percentile(aggregateDurations, 50)),
        p95_ms: round(percentile(aggregateDurations, 95)),
        p99_ms: round(percentile(aggregateDurations, 99)),
        per_repeat: perRepeat,
      };
      summary[endpoint.label][concurrency] = data;

      if (non2xx > 0 || errors > 0 || timeouts > 0 || mismatches > 0) {
        failures.push(`${endpoint.label} at concurrency ${concurrency} had non_2xx=${non2xx}, errors=${errors}, timeouts=${timeouts}, mismatches=${mismatches}.`);
      }
      if (successfulRequests !== requestsPerEndpoint * repeats) {
        failures.push(`${endpoint.label} at concurrency ${concurrency} completed ${successfulRequests}/${requestsPerEndpoint * repeats} successful responses.`);
      }
    }
  }

  const primaryConcurrency = Math.max(...concurrencies);
  const primary = Object.fromEntries(
    Object.entries(summary).map(([endpoint, byConcurrency]) => [endpoint, byConcurrency[primaryConcurrency] || byConcurrency[concurrencies.at(-1)]])
  );
  const slowestEndpoints = Object.entries(primary)
    .map(([endpoint, value]) => ({ endpoint, concurrency: value?.concurrency ?? primaryConcurrency, p95_ms: value?.p95_ms ?? null }))
    .sort((a, b) => (b.p95_ms ?? -1) - (a.p95_ms ?? -1));

  return {
    status: failures.length === 0 ? 'complete' : 'incomplete',
    missing_fields: failures,
    benchmark_failures: failures,
    deliverable_values: {
      selected_5_endpoints: endpoints.map((endpoint) => endpoint.label),
      p50_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p50_ms ?? null])),
      p95_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p95_ms ?? null])),
      p99_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p99_ms ?? null])),
    },
    by_endpoint_and_concurrency: summary,
    slowest_endpoints_by_p95: slowestEndpoints,
    raw_results: {
      benchmark_tool: benchmarkTool,
      runs,
      request_samples: requestSamples,
    },
  };
}

async function runAutocannon(client, endpoint, concurrency, repeat) {
  const samples = [];
  const warmup = warmupRequests > 0
    ? { connections: Math.min(concurrency, warmupRequests), amount: warmupRequests }
    : undefined;
  const instance = autocannon({
    url: `${baseUrl}${endpoint.path}`,
    connections: concurrency,
    amount: requestsPerEndpoint,
    timeout: timeoutSeconds,
    pipelining: 1,
    headers: {
      cookie: client.cookieHeader(),
      'user-agent': benchmarkUserAgent,
    },
    warmup,
    renderProgressBar: false,
    excludeErrorStats: true,
  });
  instance.on('response', (_client, statusCode, resBytes, responseTime) => {
    samples.push({
      endpoint: endpoint.label,
      path: endpoint.path,
      concurrency,
      repeat,
      status: Number(statusCode),
      response_time_ms: round(responseTime),
      response_bytes: resBytes,
    });
  });
  const result = await instance;
  const statusCodeCounts = statusCounts(result.statusCodeStats);
  const successfulRequests = Object.entries(statusCodeCounts)
    .filter(([status]) => Number(status) >= 200 && Number(status) < 300)
    .reduce((total, [, count]) => total + count, 0);
  const successfulDurations = samples
    .filter((sample) => sample.status >= 200 && sample.status < 300)
    .map((sample) => sample.response_time_ms);
  const summary = {
    endpoint: endpoint.label,
    path: endpoint.path,
    concurrency,
    repeat,
    requests: result.requests?.sent ?? samples.length,
    successful_requests: successfulRequests,
    non_2xx: result.non2xx ?? 0,
    errors: result.errors ?? 0,
    timeouts: result.timeouts ?? 0,
    mismatches: result.mismatches ?? 0,
    duration_seconds: round(result.duration),
    p50_ms: round(percentile(successfulDurations, 50)),
    p95_ms: round(percentile(successfulDurations, 95)),
    p99_ms: round(percentile(successfulDurations, 99)),
    status_code_counts: statusCodeCounts,
  };
  return {
    result: {
      ...summary,
      latency: pickLatency(result.latency),
      requests_per_second: pickRate(result.requests),
      throughput: pickRate(result.throughput),
    },
    samples,
    summary,
  };
}

async function readLatestSeedDataset(selectedPhase) {
  const pointerPath = path.join(repoRoot, 'audit/artifacts', selectedPhase, 'latest-seed.json');
  if (!(await pathExists(pointerPath))) return null;
  const pointer = await readJson(pointerPath);
  if (!pointer?.path) return null;
  const metricsPath = path.join(repoRoot, pointer.path, 'metrics.json');
  if (!(await pathExists(metricsPath))) return null;
  const seedMetrics = await readJson(metricsPath);
  return seedMetrics.seed_dataset || null;
}

function selectBenchmarkWikiDocument(documents) {
  const sorted = [...documents].sort((a, b) =>
    String(a.title || '').localeCompare(String(b.title || '')) || String(a.id || '').localeCompare(String(b.id || ''))
  );
  return sorted.find((document) => document.properties?.audit_seed === true) || sorted[0];
}

function authenticatedUserContext(body, loginEmail) {
  const data = body?.data || {};
  return {
    email_hash: hashString(String(data.user?.email || loginEmail).toLowerCase()),
    user_id_hash: data.user?.id ? hashString(String(data.user.id)) : null,
    is_super_admin: Boolean(data.user?.isSuperAdmin),
    workspace_id_hash: data.currentWorkspace?.id ? hashString(String(data.currentWorkspace.id)) : null,
    workspace_role: data.currentWorkspace?.role || null,
  };
}

function statusCounts(stats) {
  return Object.fromEntries(
    Object.entries(stats || {}).map(([status, value]) => [status, Number(value?.count || 0)])
  );
}

function mergeStatusCodeCounts(target, source) {
  for (const [status, count] of Object.entries(source || {})) {
    target[status] = (target[status] || 0) + count;
  }
}

function pickLatency(latency = {}) {
  return {
    min: round(latency.min),
    average: round(latency.average),
    stddev: round(latency.stddev),
    p50: round(latency.p50),
    p90: round(latency.p90),
    p95: round(latency.p95),
    p97_5: round(latency.p97_5),
    p99: round(latency.p99),
    max: round(latency.max),
  };
}

function pickRate(value = {}) {
  return {
    average: round(value.average),
    mean: round(value.mean),
    stddev: round(value.stddev),
    min: round(value.min),
    max: round(value.max),
    total: value.total ?? null,
  };
}

function validateBenchmarkSettings() {
  const maxConcurrency = Math.max(...concurrencies);
  if (requestsPerEndpoint < maxConcurrency) {
    throw new Error(`--requests must be at least the highest concurrency (${maxConcurrency}) so autocannon can open every requested connection.`);
  }
}

function parseIntegerList(value, name) {
  const values = String(value).split(',').map((item) => parsePositiveInteger(item.trim(), name));
  if (values.length === 0) throw new Error(`--${name} must include at least one positive integer.`);
  return values;
}

function parsePositiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`--${name} must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--${name} must be a non-negative integer.`);
  }
  return parsed;
}

function round(value) {
  return value === null || value === undefined || Number.isNaN(value) ? null : Math.round(value * 10) / 10;
}
