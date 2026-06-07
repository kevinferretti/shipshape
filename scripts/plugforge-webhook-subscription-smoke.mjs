#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const shipUrl = normalizeBaseUrl(
  process.env.SHIP_URL ?? process.env.OVH_APP_URL ?? 'https://ship.demos.kevinferretti.com',
);
const token = process.env.SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN ?? process.env.SHIP_WEBHOOK_SMOKE_TOKEN;
const required = parseBoolean(process.env.SHIP_WEBHOOK_SMOKE_REQUIRED);
const targetUrl = process.env.SHIP_WEBHOOK_SMOKE_TARGET_URL ?? 'https://example.com/ship-webhook-smoke';
const outputPath = resolve(
  process.env.SHIP_WEBHOOK_SMOKE_OUTPUT_PATH
    ?? join(process.env.SHIP_EVIDENCE_OUTPUT_DIR ?? 'artifacts', 'plugforge-webhook-subscription-smoke.json'),
);
const startedAt = new Date().toISOString();

await mkdir(dirname(outputPath), { recursive: true });

if (!token) {
  const evidence = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    ship_url: shipUrl,
    result: required ? 'fail' : 'skip',
    reason: 'missing SHIP_WEBHOOK_SMOKE_ACCESS_TOKEN',
    required,
    token_recorded: false,
  };
  await writeJson(outputPath, evidence);
  writeSummary(evidence);
  if (required) process.exitCode = 1;
  process.exit();
}

let createdSubscriptionId = null;
let createResult = null;
let deleteResult = null;

try {
  createResult = await timedJson(`${shipUrl}/api/v1/webhooks`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      target_url: targetUrl,
      event_types: ['document.created'],
    }),
  });

  if (createResult.status === 201 && typeof createResult.body?.id === 'string') {
    createdSubscriptionId = createResult.body.id;
    deleteResult = await timedText(`${shipUrl}/api/v1/webhooks/${encodeURIComponent(createdSubscriptionId)}`, {
      method: 'DELETE',
      headers: {
        authorization: `Bearer ${token}`,
      },
    });
  }

  const createPassed = createResult.status === 201
    && typeof createResult.body?.id === 'string'
    && createResult.body?.signing_secret;
  const deletePassed = Boolean(deleteResult && deleteResult.status === 204);

  const evidence = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    ship_url: shipUrl,
    result: createPassed && deletePassed ? 'pass' : 'fail',
    token_recorded: false,
    target_url: safeTargetUrl(targetUrl),
    checks: [
      {
        name: 'create_webhook_subscription',
        result: createPassed ? 'pass' : 'fail',
        details: {
          status: createResult.status,
          duration_ms: createResult.durationMs,
          subscription: redactSubscription(createResult.body),
          response: createPassed ? null : sanitizeBody(createResult.body ?? createResult.text),
        },
      },
      {
        name: 'delete_webhook_subscription',
        result: deletePassed ? 'pass' : 'fail',
        details: {
          status: deleteResult?.status ?? null,
          duration_ms: deleteResult?.durationMs ?? null,
          subscription_id: createdSubscriptionId,
          response: deletePassed ? null : sanitizeBody(deleteResult?.body ?? deleteResult?.text ?? null),
        },
      },
    ],
  };
  await writeJson(outputPath, evidence);
  writeSummary(evidence);
  if (evidence.result !== 'pass') process.exitCode = 1;
} catch (error) {
  const evidence = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    started_at: startedAt,
    ship_url: shipUrl,
    result: 'fail',
    token_recorded: false,
    target_url: safeTargetUrl(targetUrl),
    error: sanitizeError(error),
    create: createResult ? {
      status: createResult.status,
      response: sanitizeBody(createResult.body ?? createResult.text),
    } : null,
    delete: deleteResult ? {
      status: deleteResult.status,
      response: sanitizeBody(deleteResult.body ?? deleteResult.text),
    } : null,
  };
  await writeJson(outputPath, evidence);
  writeSummary(evidence);
  process.exitCode = 1;
}

async function timedJson(url, init = {}) {
  const response = await timedText(url, init);
  try {
    response.body = response.text ? JSON.parse(response.text) : null;
  } catch {
    response.body = null;
  }
  return response;
}

async function timedText(url, init = {}) {
  const started = performance.now();
  const response = await fetch(url, init);
  const text = await response.text();
  return {
    ok: response.ok,
    status: response.status,
    durationMs: Math.round(performance.now() - started),
    text,
    body: null,
  };
}

function redactSubscription(body) {
  if (!body || typeof body !== 'object') return null;
  return {
    id: typeof body.id === 'string' ? body.id : null,
    active: typeof body.active === 'boolean' ? body.active : null,
    event_types: Array.isArray(body.event_types) ? body.event_types : null,
    signing_secret_returned_once: typeof body.signing_secret === 'string' && body.signing_secret.length > 0,
    signing_secret_fingerprint: typeof body.signing_secret_fingerprint === 'string'
      ? body.signing_secret_fingerprint
      : null,
    signing_secret_version: Number.isInteger(body.signing_secret_version)
      ? body.signing_secret_version
      : null,
  };
}

function sanitizeBody(value) {
  if (value === null || value === undefined) return null;
  const parsed = typeof value === 'string' ? parseJsonOrString(value) : value;
  return redactSecrets(parsed);
}

function parseJsonOrString(value) {
  try {
    return JSON.parse(value);
  } catch {
    return value.slice(0, 2000);
  }
}

function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== 'object') {
    if (typeof value === 'string') {
      return value
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gu, 'Bearer [redacted]')
        .replace(/whsec_[A-Za-z0-9._~+/-]+/gu, 'whsec_[redacted]');
    }
    return value;
  }

  const redacted = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (/token|secret|authorization|password/iu.test(key)) {
      redacted[key] = '[redacted]';
    } else {
      redacted[key] = redactSecrets(entryValue);
    }
  }
  return redacted;
}

function sanitizeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gu, 'Bearer [redacted]')
    .replace(/whsec_[A-Za-z0-9._~+/-]+/gu, 'whsec_[redacted]')
    .slice(0, 2000);
}

function safeTargetUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return '[invalid target url]';
  }
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/u, '');
}

function parseBoolean(value) {
  return value === '1' || value === 'true' || value === 'TRUE' || value === 'yes';
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function writeSummary(evidence) {
  process.stdout.write(`${JSON.stringify({
    result: evidence.result,
    evidence_path: outputPath,
    ship_url: evidence.ship_url,
    required: evidence.required ?? required,
    checks: evidence.checks?.map((check) => ({ name: check.name, result: check.result })) ?? [],
    reason: evidence.reason ?? null,
  }, null, 2)}\n`);
}
