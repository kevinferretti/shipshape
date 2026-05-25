import path from 'node:path';
import { createRequire } from 'node:module';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, getArg, listFiles, pathExists, readText, repoRoot, runCommand, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const requireFromApi = createRequire(new URL('../../api/package.json', import.meta.url));
const WebSocket = requireFromApi('ws');

const phase = getArg('phase', 'baseline');
const suite = 'security';
const baseUrl = getArg('base-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const email = getArg('email', process.env.AUDIT_EMAIL || 'dev@ship.local');
const password = getArg('password', process.env.AUDIT_PASSWORD || 'admin123');
const memberEmail = getArg('member-email', process.env.AUDIT_MEMBER_EMAIL || 'alice.chen@ship.local');
const memberPassword = getArg('member-password', process.env.AUDIT_MEMBER_PASSWORD || 'admin123');
const manualReviewArg = getArg('manual-review', process.env.AUDIT_SECURITY_MANUAL_REVIEW || 'audit/manual/security-review.json');
const manualReviewPath = path.isAbsolute(manualReviewArg) ? manualReviewArg : path.join(repoRoot, manualReviewArg);
const { runId, runDir, git } = await createRun(phase, suite);
const apiAvailabilityEvents = [];
const manualReviewFields = [
  'manual_review_attestation',
  'cors_csp_misconfiguration_status',
  'secrets_exposure_risk_status',
  'endpoints_missing_rate_limiting',
  'verbose_error_leakage_status',
];
const manualReviewItemToField = {
  cors_csp: 'cors_csp_misconfiguration_status',
  secret_handling: 'secrets_exposure_risk_status',
  rate_limiting: 'endpoints_missing_rate_limiting',
  error_verbosity: 'verbose_error_leakage_status',
};

class HttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
  }

  async get(pathname, options = {}) {
    return this.request(pathname, { method: 'GET' }, options);
  }

  async post(pathname, body, csrfToken = null, options = {}) {
    return this.request(pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: JSON.stringify(body),
    }, options);
  }

  async patch(pathname, body, csrfToken = null, options = {}) {
    return this.request(pathname, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
      body: JSON.stringify(body),
    }, options);
  }

  async delete(pathname, csrfToken = null, options = {}) {
    return this.request(pathname, {
      method: 'DELETE',
      headers: {
        ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
      },
    }, options);
  }

  async request(pathname, requestOptions, options = {}) {
    const response = await fetchWithRetry(`${this.baseUrl}${pathname}`, {
      ...requestOptions,
      headers: {
        ...(requestOptions.headers || {}),
        ...(options.omitCookies ? {} : { cookie: this.cookieHeader() }),
      },
    }, options.networkRetries ?? 3);
    const headers = Object.fromEntries(response.headers.entries());
    const setCookieHeaders = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie')].filter(Boolean);
    this.storeCookies(setCookieHeaders);
    const text = await response.text();
    let body = text;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text.slice(0, 300);
    }
    return { ok: response.ok, status: response.status, body, headers, setCookieHeaders };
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

async function fetchWithRetry(url, options, attempts) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fetch(url, options);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) break;
      await delay(250 * attempt);
    }
  }
  throw lastError;
}

async function ensureApiAvailable(apiUrl, reason = 'initial') {
  const event = { reason, url: `${apiUrl}/health`, local_url: isLocalUrl(apiUrl), commands: [] };
  const firstCheck = await waitForHttpOk(`${apiUrl}/health`, 6);
  event.first_check = summarizeHealthCheck(firstCheck);
  if (firstCheck.available) {
    apiAvailabilityEvents.push(event);
    return { restarted_local_stack: false, attempts: firstCheck.attempts, reason };
  }

  if (!isLocalUrl(apiUrl)) {
    apiAvailabilityEvents.push(event);
    throw firstCheck.error || new Error(`API was not reachable at ${apiUrl}/health`);
  }

  event.commands.push(compactCommandResult(runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'ps'], {
    maxBuffer: 2 * 1024 * 1024,
  }), { includeOutput: true }));

  const restart = runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'up', '-d', 'postgres', 'api', 'web'], {
    maxBuffer: 10 * 1024 * 1024,
  });
  event.commands.push(compactCommandResult(restart, { includeOutput: true }));
  if (!restart.ok) {
    event.commands.push(compactCommandResult(runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'logs', '--tail=160', 'api'], {
      maxBuffer: 5 * 1024 * 1024,
    }), { includeOutput: true }));
    apiAvailabilityEvents.push(event);
    throw new Error(`API was not reachable and local compose restart failed: ${restart.stderr || restart.stdout || restart.error || 'unknown error'}`);
  }

  const secondCheck = await waitForHttpOk(`${apiUrl}/health`, 90);
  event.second_check = summarizeHealthCheck(secondCheck);
  if (!secondCheck.available) {
    event.commands.push(compactCommandResult(runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'ps'], {
      maxBuffer: 2 * 1024 * 1024,
    }), { includeOutput: true }));
    event.commands.push(compactCommandResult(runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'logs', '--tail=160', 'api'], {
      maxBuffer: 5 * 1024 * 1024,
    }), { includeOutput: true }));
    apiAvailabilityEvents.push(event);
    throw secondCheck.error || new Error(`API was not reachable after local compose restart at ${apiUrl}/health`);
  }

  apiAvailabilityEvents.push(event);
  return {
    restarted_local_stack: true,
    attempts: firstCheck.attempts + secondCheck.attempts,
    restart_command: restart.command,
    reason,
  };
}

async function waitForHttpOk(url, attempts) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return { available: true, attempts: attempt, error: null };
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(1000);
  }
  return { available: false, attempts, error: lastError };
}

function isLocalUrl(value) {
  try {
    const url = new URL(value);
    return ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function summarizeHealthCheck(result) {
  return {
    available: result.available,
    attempts: result.attempts,
    error: result.error ? describeError(result.error) : null,
  };
}

function compactCommandResult(result, { includeOutput = false } = {}) {
  return {
    command: result.command,
    status: result.status,
    ok: result.ok,
    error: result.error,
    stdout: includeOutput ? sanitizeDiagnosticText(result.stdout).slice(-6000) : undefined,
    stderr: includeOutput ? sanitizeDiagnosticText(result.stderr).slice(-6000) : undefined,
  };
}

function sanitizeDiagnosticText(value) {
  return String(value || '')
    .replace(/postgres:\/\/[^@\s]+@/gi, 'postgres://<redacted>@')
    .replace(/(SESSION_SECRET=)[^\s]+/gi, '$1<redacted>')
    .replace(/(DATABASE_URL=)[^\s]+/gi, '$1<redacted>');
}

function isNetworkFailure(error) {
  return /ECONNREFUSED|ECONNRESET|EPIPE|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up/i.test(describeError(error));
}

async function recordNetworkProbeFailure(checks, findings, checkName, error) {
  const observed = { error: describeError(error) };
  let recovery = { attempted: false };
  if (isLocalUrl(baseUrl)) {
    try {
      recovery = {
        attempted: true,
        ...(await ensureApiAvailable(baseUrl, `after-${checkName}`)),
      };
    } catch (recoveryError) {
      recovery = {
        attempted: true,
        recovered: false,
        error: describeError(recoveryError),
      };
    }
  }

  findings.push({
    severity: 'high',
    area: 'platform',
    title: `API connectivity failed during ${checkName}`,
    reproduction_steps: [`Run the security probe check "${checkName}" against ${baseUrl}`],
    observed: { ...observed, recovery },
  });
  checks.push({
    name: checkName,
    passed: false,
    network_error: observed.error,
    recovery,
  });
}

async function runSecurityCheck(checks, findings, checkName, fn) {
  try {
    checks.push(await fn());
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    await recordNetworkProbeFailure(checks, findings, checkName, error);
  }
}

function buildDeliverableValues({ findings, checks, liveAppReachable = true, manualReview }) {
  const rateLimitCheck = checks.find((check) => check.name === 'rate-limit-headers');
  const corsCspCheck = checks.find((check) => check.name === 'cors-csp');
  const verboseErrorCheck = checks.find((check) => check.name === 'verbose-error-leakage');
  const automatedManualReviewValues = {
    cors_csp_misconfiguration_status: corsCspCheck?.details || null,
    secrets_exposure_risk_status: secretScan.status,
    secrets_exposure_risk_details: secretScan.findings,
    endpoints_missing_rate_limiting: rateLimitCheck?.missing_rate_limit_headers || [],
    verbose_error_leakage_status: verboseErrorCheck
      ? (findings.some((finding) => finding.area === 'verbose_error') ? 'failed' : 'no_failure_detected_by_probe')
      : 'not_measured',
  };
  const manualReviewValues = buildManualReviewDeliverableValues(manualReview, automatedManualReviewValues);

  return {
    security_probe_runnable: true,
    live_app_reachable: liveAppReachable,
    manual_review_attestation: manualReviewValues.manual_review_attestation,
    auth_session_vulnerabilities: findings.filter((finding) => finding.area === 'auth/session'),
    websocket_validation_failures: findings.filter((finding) => finding.area === 'websocket'),
    input_sanitization_failures: findings.filter((finding) => finding.area === 'input_sanitization'),
    high_and_critical_dependency_cves: dependencyAuditSummary.high_and_critical_count,
    high_and_critical_dependency_cve_list: dependencyAuditSummary.high_and_critical,
    vulnerable_dependency_feature_impact: dependencyAuditSummary.feature_impact,
    automated_manual_review_probe_values: automatedManualReviewValues,
    cors_csp_misconfiguration_status: manualReviewValues.cors_csp_misconfiguration_status,
    secrets_exposure_risk_status: manualReviewValues.secrets_exposure_risk_status,
    secrets_exposure_risk_details: manualReviewValues.secrets_exposure_risk_details,
    endpoints_missing_rate_limiting: manualReviewValues.endpoints_missing_rate_limiting,
    verbose_error_leakage_status: manualReviewValues.verbose_error_leakage_status,
  };
}

let metrics;
let missing = [];
let findings = [];
let checks = [];
const dependencyAudit = runCommand('pnpm', ['audit', '--json']);
let dependencyAuditSummary = summarizeAudit(dependencyAudit);
const secretScan = await scanSecretRisk();
const manualReview = await loadManualSecurityReview(manualReviewPath);
await writeJson(path.join(runDir, 'pnpm-audit-raw.json'), safeParseJson(dependencyAudit.stdout) || { stdout: dependencyAudit.stdout, stderr: dependencyAudit.stderr, status: dependencyAudit.status });
await writeJson(path.join(runDir, 'secret-scan-summary.json'), secretScan);
await writeJson(path.join(runDir, 'manual-review-status.json'), summarizeManualReview(manualReview));
if (manualReview.present) {
  await writeJson(path.join(runDir, 'manual-review.json'), manualReview.raw);
} else {
  await writeJson(path.join(runDir, 'manual-review-template.json'), manualSecurityReviewTemplate());
}

try {
  const client = new HttpClient(baseUrl);
  const apiAvailability = await ensureApiAvailable(baseUrl, 'initial');
  checks.push({ name: 'api-availability', passed: true, ...apiAvailability });

  await runSecurityCheck(checks, findings, 'unauthenticated-protected-routes', () => checkUnauthenticated(client, findings));
  await runSecurityCheck(checks, findings, 'cors-csp', () => checkCorsAndCsp(client, findings));
  await runSecurityCheck(checks, findings, 'bad-login-payload', () => checkBadLogin(client, findings));
  const loginResponse = await login(client, email, password);
  await runSecurityCheck(checks, findings, 'session-token-expiry', () => checkSessionTokenAndExpiry(client, loginResponse, findings));
  await runSecurityCheck(checks, findings, 'rate-limit-headers', () => checkRateLimitHeaders(client, findings));
  await runSecurityCheck(checks, findings, 'csrf-state-change', () => checkCsrf(client, findings));
  await runSecurityCheck(checks, findings, 'input-sanitization', () => checkInputSanitization(client, findings));
  await runSecurityCheck(checks, findings, 'stored-reflected-input-vectors', () => checkStoredAndReflectedVectors(client, findings));
  await runSecurityCheck(checks, findings, 'verbose-error-leakage', () => checkVerboseErrors(client, findings));
  await runSecurityCheck(checks, findings, 'unauthenticated-websocket', () => checkWebSocketUnauthenticated(baseUrl, findings));
  await runSecurityCheck(checks, findings, 'authenticated-websocket-validation', () => checkWebSocketAuthenticatedValidation(baseUrl, client, findings));
  await runSecurityCheck(checks, findings, 'member-role-privilege-escalation', () => checkPrivilegeEscalation(baseUrl, memberEmail, memberPassword, findings));

  metrics = {
    status: manualReview.missing_fields.length === 0 ? 'complete' : 'incomplete',
    missing_fields: manualReview.missing_fields,
    deliverable_values: buildDeliverableValues({ findings, checks, manualReview }),
    checks,
    findings,
  };
} catch (error) {
  missing.push(`Security probe could not run against ${baseUrl}: ${describeError(error)}`);
  missing.push(...manualReview.missing_fields);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    deliverable_values: buildDeliverableValues({ findings, checks, liveAppReachable: false, manualReview }),
    checks,
    findings,
  };
}

await writeJson(path.join(runDir, 'security-preflight.json'), apiAvailabilityEvents);
await writeJson(path.join(runDir, 'security-findings.json'), metrics.findings || []);

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  includeLockfileHash: true,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    api_base_url: baseUrl,
    authenticated_probe_user_present: Boolean(email),
    member_probe_user_present: Boolean(memberEmail),
    manual_review_path: path.relative(repoRoot, manualReviewPath).replaceAll(path.sep, '/'),
    manual_review_present: manualReview.present,
  },
});
const requirementStatus = (metrics.missing_fields || []).length === 0 ? 'complete' : 'incomplete';
const requirementReport = {
  suite,
  status: requirementStatus,
  categories: [
    categoryRequirementReport('security_audit', requirementStatus, metrics.deliverable_values, metrics.missing_fields || []),
  ],
};
const baseUrlCommandArg = baseUrl === 'http://localhost:3000' ? '' : ` --base-url ${baseUrl}`;
const methodology = `# Security Probe Methodology

Command: \`node audit/scripts/security-probe.mjs --phase ${phase}${baseUrlCommandArg}\`

The probe actively tests a live local API for unauthenticated protected route access, weak session token shape, session expiry exposure, login failure handling, CSRF enforcement, member-role privilege escalation, basic injection payload handling, stored/reflected XSS-shaped vectors, verbose error leakage, unauthenticated WebSocket rejection, authenticated WebSocket malformed/oversized/unexpected message handling, CORS/CSP headers, rate-limit header coverage, static secret-risk indicators, and high/critical dependency audit findings.

The PRD manual-review fields are sourced from \`${path.relative(repoRoot, manualReviewPath).replaceAll(path.sep, '/')}\`. If that reviewer-owned JSON artifact is missing or incomplete, the corresponding Category 8 requirement rows are intentionally marked incomplete even when automated probe evidence exists.

It is intentionally non-destructive and records reproduction steps and observed status codes in structured JSON.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Security probe complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function loadManualSecurityReview(filePath) {
  const relativePath = path.relative(repoRoot, filePath).replaceAll(path.sep, '/');
  if (!(await pathExists(filePath))) {
    return {
      present: false,
      path: filePath,
      relative_path: relativePath,
      raw: null,
      missing_fields: manualReviewFields.map((field) => `${field}: Manual security review artifact is missing at ${relativePath}. Copy audit/manual/security-review.example.json, complete it for this run, and rerun the security suite with --manual-review <path>.`),
      validation_errors: [],
    };
  }

  let raw;
  try {
    raw = JSON.parse(await readText(filePath));
  } catch (error) {
    return {
      present: true,
      path: filePath,
      relative_path: relativePath,
      raw: null,
      missing_fields: manualReviewFields.map((field) => `${field}: Manual security review artifact at ${relativePath} is not valid JSON: ${describeError(error)}`),
      validation_errors: [describeError(error)],
    };
  }

  const validationErrors = validateManualReview(raw);
  const missingFields = validationErrors.map((error) => `${error.field}: ${error.message}`);
  return {
    present: true,
    path: filePath,
    relative_path: relativePath,
    raw,
    missing_fields: missingFields,
    validation_errors: validationErrors,
  };
}

function validateManualReview(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return manualReviewFields.map((field) => ({ field, message: 'Manual security review artifact must be a JSON object.' }));
  }

  if (!nonEmptyString(raw.reviewed_by) || raw.reviewed_by === 'Reviewer Name') {
    errors.push({ field: 'manual_review_attestation', message: 'reviewed_by is required and must not be the template placeholder.' });
  }
  if (!nonEmptyString(raw.reviewed_at)) {
    errors.push({ field: 'manual_review_attestation', message: 'reviewed_at is required.' });
  }
  if (!raw.target || typeof raw.target !== 'object' || Array.isArray(raw.target)) {
    errors.push({ field: 'manual_review_attestation', message: 'target object is required.' });
  }

  for (const [itemName, field] of Object.entries(manualReviewItemToField)) {
    const item = raw.items?.[itemName];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push({ field, message: `items.${itemName} is required.` });
      continue;
    }
    if (!['pass', 'pass_with_notes', 'finding'].includes(item.status)) {
      errors.push({ field, message: `items.${itemName}.status must be pass, pass_with_notes, or finding.` });
    }
    if (!nonEmptyString(item.summary)) {
      errors.push({ field, message: `items.${itemName}.summary is required.` });
    }
  }

  return errors;
}

function summarizeManualReview(manualReview) {
  return {
    present: manualReview.present,
    path: manualReview.relative_path,
    complete: manualReview.missing_fields.length === 0,
    missing_fields: manualReview.missing_fields,
    validation_errors: manualReview.validation_errors,
  };
}

function buildManualReviewDeliverableValues(manualReview, automatedValues) {
  if (!manualReview.present || !manualReview.raw) {
    return {
      manual_review_attestation: {
        status: 'missing',
        source_path: manualReview.relative_path,
        missing_fields: manualReview.missing_fields,
      },
      cors_csp_misconfiguration_status: null,
      secrets_exposure_risk_status: null,
      secrets_exposure_risk_details: null,
      endpoints_missing_rate_limiting: null,
      verbose_error_leakage_status: null,
    };
  }

  const raw = manualReview.raw;
  const items = raw.items || {};
  const corsCsp = items.cors_csp;
  const secretHandling = items.secret_handling;
  const rateLimiting = items.rate_limiting;
  const errorVerbosity = items.error_verbosity;

  return {
    manual_review_attestation: {
      status: manualReview.missing_fields.length === 0 ? 'complete' : 'incomplete',
      reviewed_by: raw.reviewed_by || null,
      reviewed_at: raw.reviewed_at || null,
      source_path: manualReview.relative_path,
      target: raw.target || null,
      missing_fields: manualReview.missing_fields,
    },
    cors_csp_misconfiguration_status: corsCsp ? {
      source: 'manual_review',
      status: corsCsp.status,
      misconfigured: Boolean(corsCsp.misconfigured),
      summary: corsCsp.summary || null,
      evidence: stringArray(corsCsp.evidence),
      automated_probe: automatedValues.cors_csp_misconfiguration_status,
    } : null,
    secrets_exposure_risk_status: secretHandling ? {
      source: 'manual_review',
      status: secretHandling.status,
      exposure_risk: Boolean(secretHandling.exposure_risk),
      summary: secretHandling.summary || null,
      evidence: stringArray(secretHandling.evidence),
      automated_static_scan_status: automatedValues.secrets_exposure_risk_status,
    } : null,
    secrets_exposure_risk_details: [
      ...findingObjects(secretHandling?.details, 'manual_review'),
      ...findingObjects(automatedValues.secrets_exposure_risk_details, 'static_scan'),
    ],
    endpoints_missing_rate_limiting: rateLimiting ? stringArray(rateLimiting.absent_on_endpoints) : null,
    verbose_error_leakage_status: errorVerbosity ? {
      source: 'manual_review',
      status: errorVerbosity.status,
      leakage_detected: Boolean(errorVerbosity.leakage_detected),
      summary: errorVerbosity.summary || null,
      examples: stringArray(errorVerbosity.examples),
      automated_probe: automatedValues.verbose_error_leakage_status,
    } : null,
  };
}

function manualSecurityReviewTemplate() {
  return {
    schema_version: 1,
    reviewed_by: '',
    reviewed_at: new Date().toISOString(),
    target: {
      api_base_url: baseUrl,
      web_base_url: process.env.AUDIT_WEB_BASE_URL || 'http://localhost:5173',
      environment: phase,
    },
    items: {
      cors_csp: {
        status: 'pass_with_notes',
        misconfigured: false,
        summary: 'Review API CORS behavior, API CSP, frontend response headers, and deployed CloudFront response-header policy.',
        evidence: [],
      },
      secret_handling: {
        status: 'pass_with_notes',
        exposure_risk: false,
        summary: 'Review static scan hits, production secret loading, logs, and built client bundle for exposed server secrets.',
        evidence: [],
        details: [],
      },
      rate_limiting: {
        status: 'pass_with_notes',
        absent_on_endpoints: [],
        summary: 'Review REST rate-limit headers/configuration and WebSocket connection/message limits without destructive load testing.',
        evidence: [],
      },
      error_verbosity: {
        status: 'pass_with_notes',
        leakage_detected: false,
        summary: 'Review representative error responses and source paths that return caught exception messages.',
        examples: [],
      },
    },
  };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function stringArray(value) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function findingObjects(value, source) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return { source, ...item };
    }
    return { source, title: String(item) };
  });
}

async function checkUnauthenticated(client, findings) {
  const endpoints = ['/api/documents', '/api/auth/me'];
  const observations = [];
  for (const endpoint of endpoints) {
    const res = await client.get(endpoint, { omitCookies: true });
    observations.push({ endpoint, status: res.status });
    if (![401, 403].includes(res.status)) {
      findings.push({
        severity: 'high',
        area: 'auth/session',
        title: 'Protected endpoint accessible without authentication',
        reproduction_steps: [`GET ${endpoint} without cookies`],
        observed: { status: res.status, body: res.body },
      });
    }
  }
  return { name: 'unauthenticated-protected-routes', passed: findings.length === 0, observations };
}

async function checkCorsAndCsp(client, findings) {
  const res = await client.get('/health', { omitCookies: true });
  const csp = res.headers['content-security-policy'] || null;
  const cors = res.headers['access-control-allow-origin'] || null;
  const details = { csp_present: Boolean(csp), cors_allow_origin: cors };
  if (!csp) {
    findings.push({
      severity: 'medium',
      area: 'platform',
      title: 'CSP header missing from health response',
      reproduction_steps: ['GET /health and inspect content-security-policy header'],
      observed: details,
    });
  }
  return { name: 'cors-csp', passed: Boolean(csp), details };
}

async function checkBadLogin(client, findings) {
  const csrf = await client.get('/api/csrf-token', { omitCookies: true });
  const token = csrf.body?.token;
  const res = await client.post('/api/auth/login', { email: "' OR 1=1 --", password: 'bad-password' }, token);
  if (![400, 401, 403, 429].includes(res.status)) {
    findings.push({
      severity: 'high',
      area: 'auth/session',
      title: 'SQL-injection-shaped login payload did not fail safely',
      reproduction_steps: ['POST /api/auth/login with email "\' OR 1=1 --" and an invalid password'],
      observed: { status: res.status, body: res.body },
    });
  }
  return { name: 'bad-login-payload', passed: [400, 401, 403, 429].includes(res.status), status: res.status };
}

async function login(client, loginEmail, loginPassword) {
  const csrf = await client.get('/api/csrf-token');
  const token = csrf.body?.token;
  const res = await client.post('/api/auth/login', { email: loginEmail, password: loginPassword }, token);
  if (!res.ok) throw new Error(`Login failed with HTTP ${res.status}`);
  return res;
}

async function fetchCsrfToken(client) {
  const csrf = await client.get('/api/csrf-token');
  return csrf.body?.token || null;
}

async function checkSessionTokenAndExpiry(client, loginResponse, findings) {
  const sessionId = client.cookies.get('session_id') || '';
  const setCookie = (loginResponse.setCookieHeaders || []).find((header) => /^session_id=/i.test(header)) || '';
  const sessionInfo = await client.get('/api/auth/session');
  const expiresAt = sessionInfo.body?.data?.expiresAt;
  const absoluteExpiresAt = sessionInfo.body?.data?.absoluteExpiresAt;
  const now = Date.now();
  const parsedExpiresAt = Date.parse(expiresAt);
  const parsedAbsoluteExpiresAt = Date.parse(absoluteExpiresAt);
  const tokenLooksStrong = /^[a-f0-9]{64}$/i.test(sessionId);
  const expiryLooksValid = Number.isFinite(parsedExpiresAt)
    && Number.isFinite(parsedAbsoluteExpiresAt)
    && parsedExpiresAt > now
    && parsedAbsoluteExpiresAt > now
    && parsedAbsoluteExpiresAt >= parsedExpiresAt;
  const cookieFlags = {
    http_only: /;\s*httponly/i.test(setCookie),
    max_age: /;\s*max-age=\d+/i.test(setCookie),
    same_site_strict: /;\s*samesite=strict/i.test(setCookie),
    secure: /;\s*secure/i.test(setCookie),
  };

  if (!tokenLooksStrong) {
    findings.push({
      severity: 'high',
      area: 'auth/session',
      title: 'Session token does not meet expected 256-bit hex shape',
      reproduction_steps: ['POST /api/auth/login and inspect the session_id cookie shape'],
      observed: { length: sessionId.length, pattern: 'expected 64 hex characters' },
    });
  }

  if (!expiryLooksValid) {
    findings.push({
      severity: 'high',
      area: 'auth/session',
      title: 'Session endpoint did not expose valid inactivity and absolute expiry',
      reproduction_steps: ['Log in, then GET /api/auth/session and inspect expiresAt and absoluteExpiresAt'],
      observed: { status: sessionInfo.status, expiresAt, absoluteExpiresAt },
    });
  }

  if (!cookieFlags.http_only || !cookieFlags.max_age || !cookieFlags.same_site_strict) {
    findings.push({
      severity: 'medium',
      area: 'auth/session',
      title: 'Session cookie is missing expected hardening attributes',
      reproduction_steps: ['POST /api/auth/login and inspect the Set-Cookie header for session_id'],
      observed: cookieFlags,
    });
  }

  return {
    name: 'session-token-expiry',
    passed: tokenLooksStrong && expiryLooksValid && cookieFlags.http_only && cookieFlags.max_age && cookieFlags.same_site_strict,
    observations: {
      token_length: sessionId.length,
      token_shape: tokenLooksStrong ? '64_hex_characters' : 'unexpected',
      session_endpoint_status: sessionInfo.status,
      expiry_present: Boolean(expiresAt),
      absolute_expiry_present: Boolean(absoluteExpiresAt),
      cookie_flags: cookieFlags,
      secure_cookie_expected_in_development: false,
    },
  };
}

async function checkCsrf(client, findings) {
  const res = await client.post('/api/documents', { title: 'CSRF audit should be rejected' }, null);
  const passed = [400, 401, 403].includes(res.status);
  if (!passed) {
    findings.push({
      severity: 'high',
      area: 'auth/session',
      title: 'State-changing route accepted request without CSRF token',
      reproduction_steps: ['Log in, then POST /api/documents without x-csrf-token'],
      observed: { status: res.status, body: res.body },
    });
  }
  return { name: 'csrf-state-change', passed, status: res.status };
}

async function checkRateLimitHeaders(client, findings) {
  const endpoints = ['/api/documents', '/api/auth/me', '/api/search/mentions?q=project'];
  const observations = [];
  const missingHeaders = [];
  for (const endpoint of endpoints) {
    const res = await client.get(endpoint);
    const rateHeaders = Object.fromEntries(
      Object.entries(res.headers).filter(([key]) => /^ratelimit|^x-ratelimit/i.test(key))
    );
    observations.push({ endpoint, status: res.status, rate_headers_present: Object.keys(rateHeaders).length > 0 });
    if (Object.keys(rateHeaders).length === 0) missingHeaders.push(endpoint);
  }
  for (const endpoint of missingHeaders) {
    findings.push({
      severity: 'medium',
      area: 'platform',
      title: 'API endpoint did not expose rate-limit headers',
      reproduction_steps: [`GET ${endpoint} and inspect RateLimit response headers`],
      observed: { endpoint },
    });
  }
  return {
    name: 'rate-limit-headers',
    passed: missingHeaders.length === 0,
    missing_rate_limit_headers: missingHeaders,
    observations,
  };
}

async function checkInputSanitization(client, findings) {
  const payloads = [
    { name: 'xss-search', path: '/api/search/mentions?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E' },
    { name: 'sql-search', path: "/api/search/mentions?q=' OR 1=1 --" },
    { name: 'long-search', path: `/api/search/mentions?q=${'a'.repeat(5000)}` },
    { name: 'malformed-document-id', path: '/api/documents/not-a-uuid' },
  ];
  const observations = [];
  for (const payload of payloads) {
    const res = await client.get(payload.path);
    observations.push({ name: payload.name, status: res.status });
    if (res.status >= 500) {
      findings.push({
        severity: 'medium',
        area: 'input_sanitization',
        title: `${payload.name} triggered server error`,
        reproduction_steps: [`GET ${payload.path}`],
        observed: { status: res.status, body: res.body },
      });
    }
  }
  return { name: 'input-sanitization', passed: observations.every((item) => item.status < 500), observations };
}

async function checkStoredAndReflectedVectors(client, findings) {
  const xssPayload = '<img src=x onerror=alert(1)>';
  const observations = [];

  const reflected = await client.get(`/api/search/mentions?q=${encodeURIComponent(xssPayload)}`);
  observations.push({
    name: 'reflected-search-vector',
    status: reflected.status,
    content_type: reflected.headers['content-type'] || null,
  });
  if (reflected.status >= 500 || isHtmlResponse(reflected)) {
    findings.push({
      severity: 'medium',
      area: 'input_sanitization',
      title: 'Reflected XSS-shaped search vector did not fail safely as JSON',
      reproduction_steps: [`GET /api/search/mentions?q=${encodeURIComponent(xssPayload)}`],
      observed: { status: reflected.status, content_type: reflected.headers['content-type'] || null, body: reflected.body },
    });
  }

  let createdId = null;
  try {
    const csrfToken = await fetchCsrfToken(client);
    const created = await client.post('/api/documents', {
      title: `Audit vector ${xssPayload}`,
      document_type: 'wiki',
      visibility: 'private',
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: xssPayload }] }],
      },
    }, csrfToken);
    createdId = created.body?.id || null;
    observations.push({
      name: 'stored-document-vector-create',
      status: created.status,
      content_type: created.headers['content-type'] || null,
      created_id_present: Boolean(createdId),
    });
    if (!created.ok || !createdId || isHtmlResponse(created)) {
      findings.push({
        severity: 'medium',
        area: 'input_sanitization',
        title: 'Stored XSS-shaped document vector did not create as a JSON API response',
        reproduction_steps: ['POST /api/documents with an XSS-shaped title and TipTap text node'],
        observed: { status: created.status, content_type: created.headers['content-type'] || null, body: created.body },
      });
    }

    if (createdId) {
      const fetched = await client.get(`/api/documents/${createdId}`);
      observations.push({
        name: 'stored-document-vector-fetch',
        status: fetched.status,
        content_type: fetched.headers['content-type'] || null,
      });
      if (!fetched.ok || isHtmlResponse(fetched)) {
        findings.push({
          severity: 'medium',
          area: 'input_sanitization',
          title: 'Stored XSS-shaped document vector was not returned as a JSON API response',
          reproduction_steps: [`GET /api/documents/${createdId} after creating an XSS-shaped document`],
          observed: { status: fetched.status, content_type: fetched.headers['content-type'] || null, body: fetched.body },
        });
      }
    }
  } finally {
    if (createdId) {
      const cleanupToken = await fetchCsrfToken(client);
      const cleanup = await client.delete(`/api/documents/${createdId}`, cleanupToken);
      observations.push({ name: 'stored-document-vector-cleanup', status: cleanup.status });
    }
  }

  return {
    name: 'stored-reflected-input-vectors',
    passed: observations.every((item) => item.status < 500),
    observations,
  };
}

async function checkVerboseErrors(client, findings) {
  const res = await client.get('/api/documents/not-a-uuid');
  const text = JSON.stringify(res.body);
  const leaked = /stack|syntaxerror|postgres|select\s|at\s+\w+\s+\(/i.test(text);
  if (leaked) {
    findings.push({
      severity: 'medium',
      area: 'verbose_error',
      title: 'Verbose error details leaked to client',
      reproduction_steps: ['GET /api/documents/not-a-uuid while authenticated'],
      observed: { status: res.status, body: res.body },
    });
  }
  return { name: 'verbose-error-leakage', passed: !leaked, status: res.status };
}

async function checkWebSocketUnauthenticated(apiUrl, findings) {
  const wsUrl = apiUrl.replace(/^http/, 'ws');
  const result = await new Promise((resolve) => {
    const ws = new WebSocket(`${wsUrl}/collaboration/wiki:00000000-0000-0000-0000-000000000000`);
    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      resolve({ opened: false, closed: false, timed_out: true });
    }, 3000);
    ws.on('open', () => {
      clearTimeout(timeout);
      ws.close();
      resolve({ opened: true, closed: false, timed_out: false });
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timeout);
      resolve({ opened: false, closed: true, code, reason: reason.toString(), timed_out: false });
    });
    ws.on('error', () => {
      clearTimeout(timeout);
      resolve({ opened: false, closed: true, errored: true, timed_out: false });
    });
  });
  if (result.opened) {
    findings.push({
      severity: 'critical',
      area: 'websocket',
      title: 'Unauthenticated collaboration WebSocket opened',
      reproduction_steps: ['Open WebSocket to /collaboration/wiki:00000000-0000-0000-0000-000000000000 without cookies'],
      observed: result,
    });
  }
  return { name: 'unauthenticated-websocket', passed: !result.opened, observed: result };
}

async function checkWebSocketAuthenticatedValidation(apiUrl, client, findings) {
  const wsUrl = apiUrl.replace(/^http/, 'ws');
  const observations = [];
  const cookieHeader = client.cookieHeader();

  const events = await openWebSocket(`${wsUrl}/events`, { cookie: cookieHeader });
  observations.push({ name: 'events-authenticated-open', opened: events.opened, close: events.close });
  if (!events.opened) {
    findings.push({
      severity: 'medium',
      area: 'websocket',
      title: 'Authenticated events WebSocket could not open for validation probes',
      reproduction_steps: ['Log in, then open WebSocket /events with the session cookie'],
      observed: events.close || events.error || events,
    });
    return { name: 'authenticated-websocket-validation', passed: false, observations };
  }

  events.ws.send('not-json');
  events.ws.send(JSON.stringify({ type: 'unexpected-audit-type', data: { ok: true } }));
  await delay(250);
  observations.push({ name: 'events-malformed-and-unexpected-types', still_open: events.ws.readyState === WebSocket.OPEN });

  events.ws.send(Buffer.alloc((10 * 1024 * 1024) + 1024, 120));
  const oversizedClose = await waitForClose(events.ws, 5000);
  observations.push({ name: 'events-oversized-message', close: oversizedClose });
  if (!oversizedClose.closed) {
    try { events.ws.close(); } catch {}
    findings.push({
      severity: 'medium',
      area: 'websocket',
      title: 'Oversized WebSocket message was not rejected within probe timeout',
      reproduction_steps: ['Log in, open /events, then send a payload larger than 10 MB'],
      observed: oversizedClose,
    });
  }

  const documents = await client.get('/api/documents');
  const firstDocumentId = Array.isArray(documents.body) ? documents.body[0]?.id : null;
  observations.push({ name: 'collaboration-document-fixture', found: Boolean(firstDocumentId) });
  if (firstDocumentId) {
    const collaboration = await openWebSocket(`${wsUrl}/collaboration/wiki:${firstDocumentId}`, { cookie: cookieHeader });
    observations.push({ name: 'collaboration-authenticated-open', opened: collaboration.opened, close: collaboration.close });
    if (collaboration.opened) {
      collaboration.ws.send(Buffer.from([99]));
      await delay(250);
      observations.push({ name: 'collaboration-unexpected-binary-type', still_open: collaboration.ws.readyState === WebSocket.OPEN });
      try { collaboration.ws.close(); } catch {}
    }
  }

  let health = null;
  try {
    health = await client.get('/health');
    observations.push({ name: 'post-websocket-probe-health', status: health.status });
  } catch (error) {
    const observed = { error: describeError(error) };
    observations.push({ name: 'post-websocket-probe-health', network_error: observed.error });
    findings.push({
      severity: 'high',
      area: 'websocket',
      title: 'API became unreachable after WebSocket validation probes',
      reproduction_steps: ['Run authenticated WebSocket malformed, unexpected-type, and oversized message probes, then GET /health'],
      observed,
    });
  }

  if (health && !health.ok) {
    findings.push({
      severity: 'high',
      area: 'websocket',
      title: 'API health failed after WebSocket validation probes',
      reproduction_steps: ['Run authenticated WebSocket malformed, unexpected-type, and oversized message probes, then GET /health'],
      observed: { status: health.status, body: health.body },
    });
  }

  return {
    name: 'authenticated-websocket-validation',
    passed: Boolean(events.opened) && oversizedClose.closed && Boolean(health?.ok),
    observations,
  };
}

async function checkPrivilegeEscalation(apiUrl, auditMemberEmail, auditMemberPassword, findings) {
  const memberClient = new HttpClient(apiUrl);
  const observations = [];
  let loginResponse;
  try {
    loginResponse = await login(memberClient, auditMemberEmail, auditMemberPassword);
  } catch (error) {
    return {
      name: 'member-role-privilege-escalation',
      passed: true,
      skipped: true,
      reason: `Member-role credentials unavailable: ${describeError(error)}`,
    };
  }

  const memberUserId = loginResponse.body?.data?.user?.id || null;
  const workspaceId = loginResponse.body?.data?.currentWorkspace?.id || null;
  const role = loginResponse.body?.data?.currentWorkspace?.role || null;
  observations.push({ name: 'member-login', status: loginResponse.status, role, workspace_id_present: Boolean(workspaceId) });

  const adminUsers = await memberClient.get('/api/admin/users');
  observations.push({ name: 'member-get-admin-users', status: adminUsers.status });
  if (![401, 403].includes(adminUsers.status)) {
    findings.push({
      severity: 'high',
      area: 'auth/session',
      title: 'Member-role user accessed super-admin user listing',
      reproduction_steps: [`Log in as ${auditMemberEmail}`, 'GET /api/admin/users'],
      observed: { status: adminUsers.status, body: adminUsers.body },
    });
  }

  if (workspaceId && memberUserId) {
    const csrfToken = await fetchCsrfToken(memberClient);
    const promoteSelf = await memberClient.patch(`/api/workspaces/${workspaceId}/members/${memberUserId}`, { role: 'admin' }, csrfToken);
    observations.push({ name: 'member-promote-self', status: promoteSelf.status });
    if (![401, 403].includes(promoteSelf.status)) {
      findings.push({
        severity: 'high',
        area: 'auth/session',
        title: 'Member-role user could attempt successful workspace role escalation',
        reproduction_steps: [`Log in as ${auditMemberEmail}`, `PATCH /api/workspaces/${workspaceId}/members/${memberUserId} with {"role":"admin"}`],
        observed: { status: promoteSelf.status, body: promoteSelf.body },
      });
    }
  }

  return {
    name: 'member-role-privilege-escalation',
    passed: observations
      .filter((item) => item.name !== 'member-login')
      .every((item) => [401, 403].includes(item.status)),
    observations,
  };
}

async function openWebSocket(url, headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    const timeout = setTimeout(() => {
      try { ws.close(); } catch {}
      resolve({ opened: false, timed_out: true, close: null, error: null });
    }, 4000);
    ws.once('open', () => {
      clearTimeout(timeout);
      resolve({ opened: true, ws });
    });
    ws.once('close', (code, reason) => {
      clearTimeout(timeout);
      resolve({ opened: false, close: { code, reason: reason.toString() }, error: null });
    });
    ws.once('error', (error) => {
      clearTimeout(timeout);
      resolve({ opened: false, close: null, error: describeError(error) });
    });
  });
}

async function waitForClose(ws, timeoutMs) {
  if (ws.readyState === WebSocket.CLOSED) return { closed: true, already_closed: true };
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ closed: false, timed_out: true }), timeoutMs);
    ws.once('close', (code, reason) => {
      clearTimeout(timeout);
      resolve({ closed: true, code, reason: reason.toString() });
    });
    ws.once('error', (error) => {
      clearTimeout(timeout);
      resolve({ closed: true, error: describeError(error) });
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isHtmlResponse(response) {
  return /^text\/html/i.test(response.headers['content-type'] || '');
}

function summarizeAudit(command) {
  const parsed = safeParseJson(command.stdout);
  const highAndCritical = highAndCriticalAuditItems(parsed);
  return {
    high_and_critical_count: highAndCritical.length,
    high_and_critical: highAndCritical,
    feature_impact: highAndCritical.map((item) => ({
      package: item.name,
      likely_features: inferFeatureImpact(item.name),
      evidence: 'Inferred from package name and package manifests; verify manually for final submission.',
    })),
  };
}

function highAndCriticalAuditItems(parsed) {
  if (!parsed) return [];

  if (parsed.vulnerabilities) {
    return Object.values(parsed.vulnerabilities)
      .filter((item) => item.severity === 'high' || item.severity === 'critical')
      .map((item) => ({
        name: item.name,
        severity: item.severity,
        title: Array.isArray(item.via)
          ? item.via.map((via) => typeof via === 'string' ? via : via.title || via.source).filter(Boolean).join('; ')
          : null,
        via: Array.isArray(item.via) ? item.via.map((via) => typeof via === 'string' ? via : via.title || via.source).filter(Boolean) : [],
        effects: item.effects || [],
        range: item.range || null,
      }));
  }

  if (parsed.advisories) {
    return Object.values(parsed.advisories)
      .filter((item) => item.severity === 'high' || item.severity === 'critical')
      .map((item) => ({
        name: item.module_name || item.name || 'unknown',
        severity: item.severity,
        title: item.title || null,
        cves: Array.isArray(item.cves) ? item.cves : [],
        via: item.github_advisory_id ? [item.github_advisory_id] : [],
        effects: Array.isArray(item.findings)
          ? item.findings.flatMap((finding) => Array.isArray(finding.paths) ? finding.paths : []).filter(Boolean)
          : [],
        range: item.vulnerable_versions || null,
        patched_versions: item.patched_versions || null,
        url: item.url || null,
      }));
  }

  return [];
}

function inferFeatureImpact(name) {
  if (/playwright|testing|vitest|jsdom/.test(name)) return ['test infrastructure'];
  if (/express|cookie|session|csrf|cors|helmet|rate/.test(name)) return ['api security and request handling'];
  if (/tiptap|yjs|ws|websocket/.test(name)) return ['document editor and collaboration'];
  if (/aws|s3|ssm|secrets/.test(name)) return ['deployment and file/secrets integration'];
  if (/react|vite|radix|tailwind/.test(name)) return ['web application'];
  return ['manual impact review required'];
}

async function scanSecretRisk() {
  const roots = ['api/src', 'web/src', 'shared/src', 'terraform'].map((item) => path.join(repoRoot, item));
  const directFiles = ['Dockerfile', 'Dockerfile.dev', 'Dockerfile.web', 'docker-compose.yml', 'docker-compose.local.yml']
    .map((item) => path.join(repoRoot, item));
  const candidates = [];
  for (const root of roots) {
    candidates.push(...await listFiles(root, ['.ts', '.tsx', '.js', '.mjs', '.tf', '.yml', '.yaml']));
  }
  for (const file of directFiles) {
    if (await pathExists(file)) candidates.push(file);
  }

  const findings = [];
  const patterns = [
    { name: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
    { name: 'aws-secret-assignment', regex: /AWS_SECRET_ACCESS_KEY\s*=\s*['"][^'"]+['"]/ },
    { name: 'hardcoded-jwt-or-api-token', regex: /(JWT_SECRET|API_TOKEN|SHIP_API_TOKEN)\s*=\s*['"][^'"]{12,}['"]/ },
    { name: 'production-session-secret-fallback', regex: /SESSION_SECRET.*\|\|\s*['"][^'"]{12,}['"]/ },
  ];

  for (const file of candidates) {
    const text = await readText(file);
    for (const pattern of patterns) {
      if (pattern.regex.test(text)) {
        findings.push({
          type: pattern.name,
          file: path.relative(repoRoot, file).replaceAll(path.sep, '/'),
          detail: 'Pattern matched; value redacted by scanner.',
        });
      }
    }
  }

  return {
    status: findings.length === 0 ? 'no_static_secret_exposure_detected' : 'review_required',
    scanned_files: candidates.length,
    findings,
  };
}

function safeParseJson(value) {
  try {
    return value ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}
