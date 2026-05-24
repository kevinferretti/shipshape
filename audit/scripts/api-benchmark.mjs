import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, getArg, percentile, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'api';
const baseUrl = getArg('base-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const email = getArg('email', process.env.AUDIT_EMAIL || 'dev@ship.local');
const password = getArg('password', process.env.AUDIT_PASSWORD || 'admin123');
const concurrencies = [10, 25, 50];
const requestsPerEndpoint = Number(getArg('requests', '50'));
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

try {
  const client = new HttpClient(baseUrl);
  await client.get('/health');
  await login(client, email, password);
  selectedEndpoints = await discoverEndpoints(client);
  metrics = await runBenchmarks(client, selectedEndpoints);
} catch (error) {
  missing.push(`API benchmark could not run against ${baseUrl}: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    deliverable_values: {
      selected_5_endpoints: [],
      p50_ms: {},
      p95_ms: {},
      p99_ms: {},
    },
  };
}

await writeJson(path.join(runDir, 'benchmark-raw.json'), metrics.raw_results || []);

const manifest = await buildManifest({
  phase,
  suite,
  runId,
  git,
});
const runContext = await buildRunContext({
  selectedEndpoints: selectedEndpoints.map((endpoint) => endpoint.label),
  benchmarkSettings: { base_url: baseUrl, concurrency_levels: concurrencies, requests_per_endpoint: requestsPerEndpoint },
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    api_base_url: baseUrl,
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

The script logs into the real API with local seed credentials, discovers a wiki document id from \`GET /api/documents?type=wiki\`, and benchmarks the 5 common-flow endpoints at 10, 25, and 50 concurrent requests.

Each request uses the authenticated session cookie. Percentiles are calculated from wall-clock request durations with non-2xx responses recorded as endpoint errors.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`API benchmark complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function login(client, loginEmail, loginPassword) {
  const csrf = await client.get('/api/csrf-token');
  const token = csrf.body?.token;
  const res = await client.post('/api/auth/login', { email: loginEmail, password: loginPassword }, token);
  if (!res.ok) throw new Error(`Login failed with HTTP ${res.status}`);
}

async function discoverEndpoints(client) {
  const docs = await client.get('/api/documents?type=wiki');
  if (!docs.ok || !Array.isArray(docs.body) || docs.body.length === 0) {
    throw new Error('Could not discover wiki document id from /api/documents?type=wiki');
  }
  const docId = docs.body[0].id;
  return [
    { label: 'GET /api/dashboard/my-week', path: '/api/dashboard/my-week' },
    { label: 'GET /api/documents', path: '/api/documents' },
    { label: 'GET /api/documents/:id', path: `/api/documents/${docId}` },
    { label: 'GET /api/issues', path: '/api/issues' },
    { label: 'GET /api/search/mentions?q=project', path: '/api/search/mentions?q=project' },
  ];
}

async function runBenchmarks(client, endpoints) {
  const raw = [];
  const summary = {};

  for (const endpoint of endpoints) {
    summary[endpoint.label] = {};
    for (const concurrency of concurrencies) {
      const durations = [];
      const errors = [];
      let completed = 0;
      const workers = Array.from({ length: concurrency }, async () => {
        while (completed < requestsPerEndpoint) {
          completed += 1;
          const started = performance.now();
          const res = await client.get(endpoint.path);
          const duration = performance.now() - started;
          durations.push(duration);
          if (!res.ok) errors.push({ status: res.status, body: res.body });
        }
      });
      await Promise.all(workers);
      const data = {
        concurrency,
        requests: durations.length,
        errors: errors.length,
        p50_ms: round(percentile(durations, 50)),
        p95_ms: round(percentile(durations, 95)),
        p99_ms: round(percentile(durations, 99)),
      };
      summary[endpoint.label][concurrency] = data;
      raw.push({ endpoint: endpoint.label, ...data });
    }
  }

  const primary = Object.fromEntries(
    Object.entries(summary).map(([endpoint, byConcurrency]) => [endpoint, byConcurrency[50] || byConcurrency[25] || byConcurrency[10]])
  );

  return {
    status: 'complete',
    missing_fields: [],
    deliverable_values: {
      selected_5_endpoints: endpoints.map((endpoint) => endpoint.label),
      p50_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p50_ms ?? null])),
      p95_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p95_ms ?? null])),
      p99_ms: Object.fromEntries(Object.entries(primary).map(([endpoint, value]) => [endpoint, value?.p99_ms ?? null])),
    },
    by_endpoint_and_concurrency: summary,
    raw_results: raw,
  };
}

function round(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}
