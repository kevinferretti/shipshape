#!/usr/bin/env node
import { gzipSync } from 'node:zlib';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requiredOpenApiPaths = ['/openapi.json', '/me', '/documents', '/documents/{id}'];
const args = new Set(process.argv.slice(2));
const publicOnly = args.has('--public-only');
const requireAuth = args.has('--require-auth');
const requireGraderMetadata = args.has('--require-grader-metadata');
const requireRegressionArtifacts = args.has('--require-regression-artifacts');

const shipUrl = normalizeBaseUrl(process.env.SHIP_URL ?? process.env.OVH_APP_URL ?? 'https://ship.demos.kevinferretti.com');
const expectedCommit = process.env.SHIP_EXPECTED_COMMIT ?? process.env.CI_COMMIT_SHA ?? execHeadFallback();
const outputDir = resolve(process.env.SHIP_EVIDENCE_OUTPUT_DIR ?? 'artifacts');
const outputPath = resolve(process.env.SHIP_EVIDENCE_OUTPUT_PATH ?? join(outputDir, 'plugforge-live-evidence.json'));
const openApiOutputPath = resolve(process.env.SHIP_OPENAPI_EVIDENCE_PATH ?? join(outputDir, 'plugforge-public-openapi.json'));
const latencyOutputPath = resolve(process.env.SHIP_LATENCY_EVIDENCE_PATH ?? join(outputDir, 'plugforge-live-latency.json'));
const bundleOutputPath = resolve(process.env.SHIP_BUNDLE_EVIDENCE_PATH ?? join(outputDir, 'plugforge-live-bundle.json'));

await mkdir(outputDir, { recursive: true });

const startedAt = new Date().toISOString();
const checks = [];
const latencySamples = [];

try {
  const health = await timedJson(`${shipUrl}/health`);
  latencySamples.push(toLatencySample('GET /health', health));
  const healthCommit = typeof health.body?.commit === 'string' ? health.body.commit : null;
  addCheck('deployment_identity', health.ok && (!expectedCommit || healthCommit === expectedCommit), {
    url: `${shipUrl}/health`,
    expected_commit: expectedCommit || null,
    observed_commit: healthCommit,
    status: health.status,
  });

  const openApi = await timedText(`${shipUrl}/api/v1/openapi.json`);
  latencySamples.push(toLatencySample('GET /api/v1/openapi.json', openApi));
  await writeFile(openApiOutputPath, openApi.body);
  const openApiDocument = JSON.parse(openApi.body);
  const missingPaths = requiredOpenApiPaths.filter((path) => !openApiDocument.paths?.[path]);
  addCheck('public_openapi', openApi.ok && openApiDocument.openapi === '3.1.0' && missingPaths.length === 0, {
    url: `${shipUrl}/api/v1/openapi.json`,
    artifact_path: relativePath(openApiOutputPath),
    openapi: openApiDocument.openapi,
    required_paths: requiredOpenApiPaths,
    missing_paths: missingPaths,
    status: openApi.status,
  });

  const bundleEvidence = await collectBundleEvidence();
  await writeJson(bundleOutputPath, bundleEvidence);
  addCheck('bundle_size', bundleEvidence.assets.length > 0, {
    artifact_path: relativePath(bundleOutputPath),
    asset_count: bundleEvidence.assets.length,
    total_gzip_bytes: bundleEvidence.total_gzip_bytes,
  });

  const authEvidence = publicOnly ? null : await collectAuthEvidence();
  if (authEvidence) {
    checks.push(...authEvidence.checks);
    latencySamples.push(...authEvidence.latencySamples);
  }

  const regressionEvidence = await collectRegressionEvidence();
  checks.push(...regressionEvidence.checks);

  const latencyEvidence = {
    recorded_at: new Date().toISOString(),
    ship_url: shipUrl,
    samples: latencySamples,
    p95_ms: percentile(latencySamples.map((sample) => sample.duration_ms), 95),
  };
  await writeJson(latencyOutputPath, latencyEvidence);
  addCheck('latency', latencySamples.length > 0, {
    artifact_path: relativePath(latencyOutputPath),
    sample_count: latencySamples.length,
    p95_ms: latencyEvidence.p95_ms,
  });

  const evidence = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    ship_url: shipUrl,
    expected_commit: expectedCommit || null,
    public_openapi_url: `${shipUrl}/api/v1/openapi.json`,
    mode: publicOnly ? 'public-only' : 'full',
    checks,
    artifacts: {
      openapi: relativePath(openApiOutputPath),
      latency: relativePath(latencyOutputPath),
      bundle: relativePath(bundleOutputPath),
    },
    result: checks.some((check) => check.result === 'fail') ? 'fail' : 'pass',
  };
  await writeJson(outputPath, evidence);

  process.stdout.write(`${JSON.stringify({
    result: evidence.result,
    evidence_path: relativePath(outputPath),
    public_openapi_url: evidence.public_openapi_url,
    expected_commit: evidence.expected_commit,
    failed_checks: evidence.checks.filter((check) => check.result === 'fail').map((check) => check.name),
  }, null, 2)}\n`);

  if (evidence.result !== 'pass') {
    process.exitCode = 1;
  }
} catch (error) {
  const failure = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    ship_url: shipUrl,
    expected_commit: expectedCommit || null,
    public_openapi_url: `${shipUrl}/api/v1/openapi.json`,
    mode: publicOnly ? 'public-only' : 'full',
    result: 'fail',
    error: error instanceof Error ? error.message : String(error),
    checks,
  };
  await writeJson(outputPath, failure);
  console.error(failure.error);
  process.exitCode = 1;
}

async function collectAuthEvidence() {
  const metadata = await readGraderMetadata();
  const token = process.env.SHIP_GRADER_OAUTH_ACCESS_TOKEN;
  const flowEvidence = process.env.SHIP_GRADER_OAUTH_FLOW_EVIDENCE;
  const checks = [];
  const latencySamples = [];

  if (!token) {
    addOptionalCheck(checks, 'oauth_pkce_smoke', requireAuth, {
      status: requireAuth ? 'missing SHIP_GRADER_OAUTH_ACCESS_TOKEN' : 'skipped',
      token_recorded: false,
    });
    addOptionalCheck(checks, 'sdk_smoke', requireAuth, {
      status: requireAuth ? 'missing SHIP_GRADER_OAUTH_ACCESS_TOKEN' : 'skipped',
      token_recorded: false,
    });
    return { checks, latencySamples };
  }

  addLocalCheck(checks, 'grader_oauth_app', Boolean(metadata) || !requireGraderMetadata, {
    status: metadata ? 'recorded' : 'missing metadata',
    metadata: metadata ?? null,
  });
  addLocalCheck(checks, 'oauth_pkce_handoff', flowEvidence === 'authorization-code-pkce' || !requireAuth, {
    status: flowEvidence === 'authorization-code-pkce'
      ? 'operator token source confirms Authorization Code + PKCE'
      : 'missing SHIP_GRADER_OAUTH_FLOW_EVIDENCE=authorization-code-pkce',
  });

  const me = await timedJson(`${shipUrl}/api/v1/me`, { headers: bearerHeaders(token) });
  latencySamples.push(toLatencySample('GET /api/v1/me', me));
  addLocalCheck(checks, 'oauth_me', me.ok, {
    status: me.status,
    user: redactIdentity(me.body?.user),
    workspace: redactIdentity(me.body?.workspace),
    scopes: Array.isArray(me.body?.scopes) ? me.body.scopes : null,
    request_id: me.body?.request_id ?? null,
  });

  const documents = await timedJson(`${shipUrl}/api/v1/documents`, { headers: bearerHeaders(token) });
  latencySamples.push(toLatencySample('GET /api/v1/documents', documents));
  addLocalCheck(checks, 'oauth_documents_read', documents.ok, {
    status: documents.status,
    item_count: Array.isArray(documents.body?.data) ? documents.body.data.length : null,
  });

  const deniedWrite = await timedJson(`${shipUrl}/api/v1/documents`, {
    method: 'POST',
    headers: {
      ...bearerHeaders(token),
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      title: `Plugforge read-only smoke ${new Date().toISOString()}`,
      content: { type: 'doc', source: 'plugforge-live-evidence' },
    }),
  });
  latencySamples.push(toLatencySample('POST /api/v1/documents denied', deniedWrite));
  addLocalCheck(checks, 'oauth_documents_write_denied', deniedWrite.status === 403, {
    status: deniedWrite.status,
    error_code: deniedWrite.body?.code ?? null,
    required_scope: deniedWrite.body?.details?.required_scope ?? null,
  });

  const sdkCheck = await runSdkSmoke(token, me.body);
  checks.push(sdkCheck);

  return { checks, latencySamples };
}

async function readGraderMetadata() {
  const safeSummaryPath = process.env.SHIP_GRADER_OAUTH_SAFE_SUMMARY_PATH;
  if (safeSummaryPath) {
    const parsed = JSON.parse(await readFile(safeSummaryPath, 'utf8'));
    if (Object.hasOwn(parsed, 'client_secret')) {
      throw new Error('SHIP_GRADER_OAUTH_SAFE_SUMMARY_PATH must not point at raw credential JSON containing client_secret');
    }
    return normalizeGraderMetadata(parsed);
  }

  const envMetadata = {
    client_id: process.env.SHIP_GRADER_OAUTH_CLIENT_ID,
    name: process.env.SHIP_GRADER_OAUTH_APP_NAME ?? 'Plugforge Grader Read-Only',
    redirect_uris: splitCsv(process.env.SHIP_GRADER_OAUTH_REDIRECT_URIS ?? process.env.SHIP_GRADER_OAUTH_REDIRECT_URI ?? ''),
    requested_scopes: splitCsv(process.env.SHIP_GRADER_OAUTH_SCOPES ?? 'documents:read'),
    workspace_id: process.env.SHIP_GRADER_OAUTH_WORKSPACE_ID,
  };
  if (!envMetadata.client_id && !envMetadata.workspace_id && envMetadata.redirect_uris.length === 0) {
    return null;
  }
  return normalizeGraderMetadata(envMetadata);
}

function normalizeGraderMetadata(metadata) {
  return {
    client_id: redactClientId(metadata.client_id),
    name: metadata.name ?? null,
    redirect_uris: Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [],
    requested_scopes: Array.isArray(metadata.requested_scopes) ? metadata.requested_scopes : [],
    workspace_id: redactId(metadata.workspace_id),
    owner_user_id: redactId(metadata.owner_user_id),
    rotated_existing_secret: typeof metadata.rotated_existing_secret === 'boolean' ? metadata.rotated_existing_secret : null,
    credentials_file_mode: metadata.credentials_file_mode ?? null,
  };
}

async function runSdkSmoke(token, expectedMe) {
  try {
    const sdk = await import(new URL('../sdk/dist/index.js', import.meta.url));
    const client = new sdk.ShipClient({ baseUrl: shipUrl, token });
    const sdkMe = await client.me();
    return {
      name: 'sdk_me',
      result: sameIdentity(expectedMe, sdkMe) ? 'pass' : 'fail',
      details: {
        sdk_package: '@ship/sdk',
        user: redactIdentity(sdkMe.user),
        workspace: redactIdentity(sdkMe.workspace),
        matches_oauth_me: sameIdentity(expectedMe, sdkMe),
      },
    };
  } catch (error) {
    return {
      name: 'sdk_me',
      result: requireAuth ? 'fail' : 'skip',
      details: {
        error: error instanceof Error ? error.message : String(error),
        hint: 'Run pnpm build:sdk before the full live evidence smoke.',
      },
    };
  }
}

async function collectBundleEvidence() {
  const index = await timedText(`${shipUrl}/`);
  const assetPaths = [...index.body.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)]
    .map((match) => match[1])
    .filter((path) => !path.startsWith('http'));
  const uniqueAssetPaths = [...new Set(assetPaths)];
  const assets = [];

  for (const assetPath of uniqueAssetPaths) {
    const url = new URL(assetPath, shipUrl).toString();
    const asset = await timedText(url);
    assets.push({
      path: new URL(url).pathname,
      status: asset.status,
      bytes: Buffer.byteLength(asset.body),
      gzip_bytes: gzipSync(asset.body).byteLength,
      duration_ms: asset.durationMs,
    });
  }

  return {
    recorded_at: new Date().toISOString(),
    ship_url: shipUrl,
    index_status: index.status,
    assets,
    total_bytes: assets.reduce((sum, asset) => sum + asset.bytes, 0),
    total_gzip_bytes: assets.reduce((sum, asset) => sum + asset.gzip_bytes, 0),
  };
}

async function collectRegressionEvidence() {
  const checks = [];
  const requiredArtifacts = {
    query_count: process.env.SHIP_QUERY_COUNT_EVIDENCE_PATH,
    audit_tests: process.env.SHIP_AUDIT_TEST_EVIDENCE_PATH,
    ttfe_public_smoke: process.env.SHIP_TTFE_PUBLIC_EVIDENCE_PATH,
  };

  for (const [name, artifactPath] of Object.entries(requiredArtifacts)) {
    if (!artifactPath) {
      addOptionalCheck(checks, name, requireRegressionArtifacts, {
        status: requireRegressionArtifacts ? 'missing artifact path environment variable' : 'skipped',
      });
      continue;
    }
    const exists = await fileExists(artifactPath);
    addLocalCheck(checks, name, exists, {
      artifact_path: artifactPath,
      status: exists ? 'recorded' : 'missing file',
    });
  }

  return { checks };
}

async function timedJson(url, options) {
  const response = await timedFetch(url, options);
  let body = null;
  try {
    body = response.text ? JSON.parse(response.text) : null;
  } catch {
    body = null;
  }
  return { ...response, body };
}

async function timedText(url, options) {
  const response = await timedFetch(url, options);
  return { ...response, body: response.text };
}

async function timedFetch(url, options) {
  const started = performance.now();
  const response = await fetch(url, options);
  const text = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    text,
  };
}

function toLatencySample(name, response) {
  return {
    name,
    status: response.status,
    duration_ms: response.durationMs,
  };
}

function addCheck(name, pass, details) {
  addLocalCheck(checks, name, pass, details);
}

function addLocalCheck(target, name, pass, details) {
  target.push({
    name,
    result: pass ? 'pass' : 'fail',
    details,
  });
}

function addOptionalCheck(target, name, required, details) {
  target.push({
    name,
    result: required ? 'fail' : 'skip',
    details,
  });
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function fileExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function bearerHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

function sameIdentity(left, right) {
  return Boolean(left?.user?.id && right?.user?.id && left.user.id === right.user.id)
    && Boolean(left?.workspace?.id && right?.workspace?.id && left.workspace.id === right.workspace.id);
}

function redactIdentity(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return {
    id: redactId(value.id),
    email_domain: typeof value.email === 'string' ? value.email.split('@')[1] ?? null : null,
    name_present: typeof value.name === 'string' && value.name.length > 0,
  };
}

function redactClientId(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }
  if (value.length <= 12) {
    return `${value.slice(0, 3)}...`;
  }
  return `${value.slice(0, 12)}...${value.slice(-6)}`;
}

function redactId(value) {
  if (!value || typeof value !== 'string') {
    return null;
  }
  return value.length <= 8 ? `${value.slice(0, 2)}...` : `${value.slice(0, 8)}...${value.slice(-4)}`;
}

function splitCsv(value) {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function percentile(values, percentileValue) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.ceil((percentileValue / 100) * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, index))];
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/g, '');
}

function relativePath(path) {
  return path.startsWith(repoRoot) ? path.slice(repoRoot.length + 1) : path;
}

function execHeadFallback() {
  return process.env.GIT_COMMIT_SHA ?? '';
}
