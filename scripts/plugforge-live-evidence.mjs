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
  const healthCommit = typeof health.body?.commit === 'string'
    ? health.body.commit
    : typeof health.body?.build?.commit === 'string'
      ? health.body.build.commit
      : null;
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
  const bundleFetchesOk = bundleEvidence.index_ok
    && bundleEvidence.assets.length > 0
    && bundleEvidence.assets.every((asset) => asset.ok);
  addCheck('bundle_size', bundleFetchesOk, {
    artifact_path: relativePath(bundleOutputPath),
    asset_count: bundleEvidence.assets.length,
    index_status: bundleEvidence.index_status,
    failed_assets: bundleEvidence.assets.filter((asset) => !asset.ok).map((asset) => ({
      path: asset.path,
      status: asset.status,
    })),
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

  addLocalCheck(checks, 'oauth_pkce_handoff', flowEvidence === 'authorization-code-pkce' || !requireAuth, {
    status: flowEvidence === 'authorization-code-pkce'
      ? 'operator token source confirms Authorization Code + PKCE'
      : 'missing SHIP_GRADER_OAUTH_FLOW_EVIDENCE=authorization-code-pkce',
  });

  const me = await timedJson(`${shipUrl}/api/v1/me`, { headers: bearerHeaders(token) });
  latencySamples.push(toLatencySample('GET /api/v1/me', me));
  addLocalCheck(checks, 'oauth_me', me.ok, {
    status: me.status,
    app: redactApp(me.body?.app),
    user: redactIdentity(me.body?.user),
    workspace: redactIdentity(me.body?.workspace),
    scopes: Array.isArray(me.body?.scopes) ? me.body.scopes : null,
    request_id: me.body?.request_id ?? null,
  });
  const graderComparison = compareGraderMetadataToToken(metadata?.raw ?? null, me.body);
  addLocalCheck(checks, 'grader_oauth_app', graderComparison.matches || !requireGraderMetadata, {
    status: graderComparison.status,
    metadata: metadata?.safe ?? null,
    live_app: redactApp(me.body?.app),
    live_workspace: redactIdentity(me.body?.workspace),
    live_scopes: Array.isArray(me.body?.scopes) ? me.body.scopes : null,
    mismatches: graderComparison.mismatches,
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
  const raw = {
    client_id: stringOrNull(metadata.client_id),
    name: metadata.name ?? null,
    redirect_uris: Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [],
    requested_scopes: Array.isArray(metadata.requested_scopes) ? metadata.requested_scopes : [],
    workspace_id: stringOrNull(metadata.workspace_id),
    owner_user_id: stringOrNull(metadata.owner_user_id),
    rotated_existing_secret: typeof metadata.rotated_existing_secret === 'boolean' ? metadata.rotated_existing_secret : null,
    credentials_file_mode: metadata.credentials_file_mode ?? null,
  };
  return {
    raw,
    safe: {
      client_id: redactClientId(raw.client_id),
      name: raw.name,
      redirect_uris: raw.redirect_uris,
      requested_scopes: raw.requested_scopes,
      workspace_id: redactId(raw.workspace_id),
      owner_user_id: redactId(raw.owner_user_id),
      rotated_existing_secret: raw.rotated_existing_secret,
      credentials_file_mode: raw.credentials_file_mode,
    },
  };
}

function compareGraderMetadataToToken(metadata, meBody) {
  if (!metadata) {
    return {
      matches: false,
      status: 'missing metadata',
      mismatches: ['metadata'],
    };
  }
  if (!meBody || typeof meBody !== 'object') {
    return {
      matches: false,
      status: 'missing /api/v1/me body',
      mismatches: ['me'],
    };
  }

  const mismatches = [];
  if (!metadata.client_id || meBody.app?.clientId !== metadata.client_id) {
    mismatches.push('client_id');
  }
  if (!metadata.workspace_id || meBody.workspace?.id !== metadata.workspace_id) {
    mismatches.push('workspace_id');
  }
  if (!sameStringSet(meBody.scopes, metadata.requested_scopes)) {
    mismatches.push('scopes');
  }

  return {
    matches: mismatches.length === 0,
    status: mismatches.length === 0 ? 'live token matches grader OAuth metadata' : 'live token does not match grader OAuth metadata',
    mismatches,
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
      ok: asset.ok,
      status: asset.status,
      bytes: Buffer.byteLength(asset.body),
      gzip_bytes: gzipSync(asset.body).byteLength,
      duration_ms: asset.durationMs,
    });
  }

  return {
    recorded_at: new Date().toISOString(),
    ship_url: shipUrl,
    index_ok: index.ok,
    index_status: index.status,
    assets,
    total_bytes: assets.reduce((sum, asset) => sum + asset.bytes, 0),
    total_gzip_bytes: assets.reduce((sum, asset) => sum + asset.gzip_bytes, 0),
  };
}

async function collectRegressionEvidence() {
  const checks = [];
  const requiredArtifacts = {
    query_count: {
      path: process.env.SHIP_QUERY_COUNT_EVIDENCE_PATH,
      kind: 'audit-run-pointer',
      suite: 'database',
    },
    audit_tests: {
      path: process.env.SHIP_AUDIT_TEST_EVIDENCE_PATH,
      kind: 'audit-run-pointer',
      suite: 'tests',
    },
    ttfe_public_smoke: {
      path: process.env.SHIP_TTFE_PUBLIC_EVIDENCE_PATH,
      kind: 'ttfe-drill',
      suite: 'ttfe',
    },
  };

  for (const [name, artifact] of Object.entries(requiredArtifacts)) {
    const artifactPath = artifact.path;
    if (!artifactPath) {
      addOptionalCheck(checks, name, requireRegressionArtifacts, {
        status: requireRegressionArtifacts ? 'missing artifact path environment variable' : 'skipped',
      });
      continue;
    }
    const validation = await validateRegressionArtifact(artifact);
    addLocalCheck(checks, name, validation.valid, validation.details);
  }

  return { checks };
}

async function validateRegressionArtifact(artifact) {
  if (!(await fileExists(artifact.path))) {
    return {
      valid: false,
      details: {
        artifact_path: artifact.path,
        status: 'missing file',
      },
    };
  }

  if (artifact.kind === 'ttfe-drill') {
    return validateTtfeArtifact(artifact.path);
  }

  return validateAuditRunArtifact(artifact);
}

async function validateAuditRunArtifact(artifact) {
  try {
    const pointer = JSON.parse(await readFile(artifact.path, 'utf8'));
    const pointerSuiteMatches = pointer.suite === artifact.suite;
    const runPath = pointer.path ? resolve(repoRoot, pointer.path) : dirname(resolve(artifact.path));
    const manifest = JSON.parse(await readFile(join(runPath, 'manifest.json'), 'utf8'));
    const metrics = JSON.parse(await readFile(join(runPath, 'metrics.json'), 'utf8'));
    const measuredCommit = manifest.product_git_sha ?? manifest.git_sha ?? null;
    const commitMatches = !expectedCommit || measuredCommit === expectedCommit;
    const suiteMatches = pointerSuiteMatches && manifest.suite === artifact.suite;
    const complete = metrics.status === 'complete';
    const shape = auditArtifactShapeStatus(artifact.suite, metrics);
    const valid = suiteMatches && complete && shape.valid && commitMatches;

    return {
      valid,
      details: {
        artifact_path: artifact.path,
        status: valid ? 'current complete artifact recorded' : 'artifact validation failed',
        pointer_path: pointer.path ?? null,
        run_id: manifest.run_id ?? pointer.run_id ?? null,
        suite: manifest.suite ?? pointer.suite ?? null,
        metrics_status: metrics.status ?? null,
        expected_commit: expectedCommit || null,
        measured_commit: measuredCommit,
        product_git_sha: manifest.product_git_sha ?? null,
        git_sha: manifest.git_sha ?? null,
        shape_status: shape.status,
      },
    };
  } catch (error) {
    return {
      valid: false,
      details: {
        artifact_path: artifact.path,
        status: 'artifact validation error',
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function auditArtifactShapeStatus(suite, metrics) {
  if (suite === 'database') {
    const values = metrics.deliverable_values;
    const valid = values
      && typeof values.total_queries_per_flow === 'object'
      && values.total_queries_per_flow !== null
      && typeof values.n_plus_one_detected === 'object'
      && values.n_plus_one_detected !== null;
    return {
      valid,
      status: valid ? 'database query-count values present' : 'missing database query-count values',
    };
  }
  if (suite === 'tests') {
    const values = metrics.deliverable_values;
    const valid = values
      && Number.isFinite(Number(values.fail_count))
      && Number.isFinite(Number(values.flaky_count))
      && Number.isFinite(Number(values.total_tests));
    return {
      valid,
      status: valid ? 'audit test summary values present' : 'missing audit test summary values',
    };
  }
  return { valid: false, status: `unsupported audit suite ${suite}` };
}

async function validateTtfeArtifact(artifactPath) {
  try {
    const artifact = JSON.parse(await readFile(artifactPath, 'utf8'));
    const measuredCommit = artifact.commit ?? artifact.git_sha ?? null;
    const commitMatches = !expectedCommit || measuredCommit === expectedCommit;
    const valid = artifact.drill === 'ttfe' && artifact.status === 'pass' && commitMatches;
    return {
      valid,
      details: {
        artifact_path: artifactPath,
        status: valid ? 'current TTFE artifact recorded' : 'TTFE artifact validation failed',
        drill: artifact.drill ?? null,
        drill_status: artifact.status ?? null,
        expected_commit: expectedCommit || null,
        measured_commit: measuredCommit,
        total_elapsed_ms: artifact.total_elapsed_ms ?? null,
        threshold_ms: artifact.threshold_ms ?? null,
      },
    };
  } catch (error) {
    return {
      valid: false,
      details: {
        artifact_path: artifactPath,
        status: 'TTFE artifact validation error',
        error: error instanceof Error ? error.message : String(error),
      },
    };
  }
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

function redactApp(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  return {
    id: redactId(value.id),
    client_id: redactClientId(value.clientId),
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

function sameStringSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length || right.length === 0) {
    return false;
  }
  const normalize = (values) => values.map((value) => String(value)).sort();
  const leftValues = normalize(left);
  const rightValues = normalize(right);
  return leftValues.every((value, index) => value === rightValues[index]);
}

function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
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
