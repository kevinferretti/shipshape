#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { chromium } from '@playwright/test';

const execFileAsync = promisify(execFile);

const MAX_LATENCY_MS = 5 * 60 * 1000;
const POLL_MS = 10 * 1000;
const STALE_AGE = "365 days";

const envFileConfig = await readEnvFile(process.env.SHIP_ENV_FILE || resolve(homedir(), '.ship', '.env'));
const config = {
  baseUrl: normalizeBaseUrl(
    process.env.FLEETGRAPH_DEPLOYMENT_URL ||
      process.env.SHIP_DEPLOYMENT_URL ||
      process.env.SHIP_URL ||
      envFileConfig.SHIP_URL ||
      'https://ship.demos.kevinferretti.com'
  ),
  apiToken: process.env.SHIP_API_TOKEN || process.env.FLEETGRAPH_API_TOKEN || envFileConfig.SHIP_API_TOKEN,
  sshTarget: process.env.OVH_SSH_TARGET || 'ai-workflow-ovh',
  remoteDir: process.env.OVH_REMOTE_DIR || '/opt/shipshape/src',
  composeFile: process.env.OVH_COMPOSE_FILE || 'deploy/ovh/docker-compose.yml',
  outDir: process.env.FLEETGRAPH_OVH_LATENCY_ARTIFACT_DIR || 'api/artifacts',
};

if (!config.apiToken) {
  throw new Error('Set SHIP_API_TOKEN or FLEETGRAPH_API_TOKEN, or configure ~/.ship/.env.');
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const artifactBase = resolve(config.outDir, `fleetgraph-ovh-stale-latency-${stamp}`);
const jsonPath = `${artifactBase}.json`;
const screenshotPath = `${artifactBase}.jpg`;

const auth = { Authorization: `Bearer ${config.apiToken}` };
const health = await getJson('/health', {});
const authMe = await getJson('/api/auth/me', auth);
const currentWorkspaceResponse = await getJson('/api/workspaces/current', auth);
const user = authMe?.data?.user;
const workspace = currentWorkspaceResponse?.data?.workspace || authMe?.data?.currentWorkspace;

if (!user?.id || !workspace?.id) {
  throw new Error('Authenticated user/workspace context missing from /api/auth/me.');
}

const title = `FleetGraph OVH stale latency evidence ${new Date().toISOString()}`;
const createdIssue = await postJson('/api/issues', {
  title,
  state: 'in_progress',
  priority: 'medium',
  assignee_id: user.id,
  source: 'internal',
});
const issue = createdIssue?.id ? createdIssue : createdIssue?.data || createdIssue?.issue;
if (!issue?.id) {
  throw new Error(`Issue creation did not return an id: ${JSON.stringify(createdIssue).slice(0, 500)}`);
}

const introduced = await ageIssueOnOvh(issue.id, workspace.id);
const eventIntroducedAt = introduced.event_introduced_at || new Date().toISOString();
const deadline = new Date(eventIntroducedAt).getTime() + MAX_LATENCY_MS;
let actionItem = null;
let actionItemsObservedAt = null;
let attempts = 0;

while (Date.now() <= deadline) {
  attempts += 1;
  const observedAt = new Date().toISOString();
  const actionItems = await getJson('/api/accountability/action-items', auth);
  actionItem = (actionItems?.items || []).find(
    (item) => item.accountability_type === 'fleetgraph_finding' && item.accountability_target_id === issue.id
  );
  if (actionItem) {
    actionItemsObservedAt = observedAt;
    break;
  }
  await sleep(POLL_MS);
}

if (!actionItem || !actionItemsObservedAt) {
  throw new Error(`No FleetGraph action item surfaced for ${issue.id} within ${MAX_LATENCY_MS}ms.`);
}

const finding = await getFindingFromOvh(issue.id, workspace.id);
const sessionId = randomBytes(32).toString('hex');
await createBrowserSession(sessionId, user.id, workspace.id);
const modalObservedAt = await captureModalScreenshot(sessionId, title, screenshotPath);

const eventMs = new Date(eventIntroducedAt).getTime();
const actionItemsElapsedMs = new Date(actionItemsObservedAt).getTime() - eventMs;
const modalElapsedMs = new Date(modalObservedAt).getTime() - eventMs;

const evidence = {
  generated_at: new Date().toISOString(),
  target: {
    base_url: config.baseUrl,
    health_url: `${config.baseUrl}/health`,
    ovh_ssh_target: config.sshTarget,
  },
  health: {
    status: health?.status || null,
    build: health?.build || null,
  },
  workspace: {
    id: workspace.id,
    name: workspace.name || null,
    fleetgraph_polling_enabled: workspace.fleetGraphPollingEnabled ?? null,
  },
  user: {
    id: user.id,
    email: user.email || null,
    name: user.name || null,
  },
  issue: {
    id: issue.id,
    title,
    display_id: issue.display_id || null,
    state: issue.state || 'in_progress',
    priority: issue.priority || 'medium',
    assignee_id: user.id,
    issue_updated_at_after_aging: introduced.issue_updated_at || null,
    stale_age: STALE_AGE,
  },
  detection_latency: {
    target_ms: MAX_LATENCY_MS,
    scheduler_waited: true,
    manual_scheduler_invoked: false,
    event_introduced_at: eventIntroducedAt,
    action_items_api_observed_at: actionItemsObservedAt,
    action_items_elapsed_ms: actionItemsElapsedMs,
    action_items_poll_attempts: attempts,
    modal_observed_at: modalObservedAt,
    modal_elapsed_ms: modalElapsedMs,
    passed: actionItemsElapsedMs <= MAX_LATENCY_MS && modalElapsedMs <= MAX_LATENCY_MS,
  },
  finding: finding || null,
  action_item: sanitizeActionItem(actionItem),
  artifacts: {
    json: toRepoPath(jsonPath),
    screenshot: toRepoPath(screenshotPath),
  },
};

await mkdir(dirname(jsonPath), { recursive: true });
await writeFile(jsonPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

if (!evidence.detection_latency.passed) {
  throw new Error(`Latency target missed. Wrote ${jsonPath}`);
}

console.log(`FleetGraph OVH stale latency evidence passed. Wrote ${jsonPath}`);
console.log(`Screenshot: ${screenshotPath}`);

async function getJson(path, headers = {}) {
  const response = await fetch(`${config.baseUrl}${path}`, { headers });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Expected JSON from ${path}, got HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${path}: ${JSON.stringify(parsed).slice(0, 500)}`);
  }
  return parsed;
}

async function postJson(path, body) {
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      ...auth,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Expected JSON from ${path}, got HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${path}: ${JSON.stringify(parsed).slice(0, 500)}`);
  }
  return parsed;
}

async function ageIssueOnOvh(issueId, workspaceId) {
  const sql = `
WITH updated AS (
  UPDATE documents
     SET updated_at = now() - interval '${STALE_AGE}'
   WHERE id = '${issueId}'::uuid
     AND workspace_id = '${workspaceId}'::uuid
     AND document_type = 'issue'
   RETURNING id, workspace_id, updated_at
)
SELECT now()::timestamptz, id::text, workspace_id::text, updated_at::timestamptz
FROM updated;
`;
  const output = await runPsql(sql);
  const line = output.split(/\r?\n/).find((candidate) => candidate.includes('|'));
  if (!line) {
    throw new Error(`OVH issue aging query returned no row: ${output}`);
  }
  const [event_introduced_at, returnedIssueId, returnedWorkspaceId, issue_updated_at] = line.split('|');
  if (returnedIssueId !== issueId || returnedWorkspaceId !== workspaceId) {
    throw new Error(`OVH issue aging returned unexpected row: ${line}`);
  }
  return { event_introduced_at, issue_updated_at };
}

async function getFindingFromOvh(issueId, workspaceId) {
  const sql = `
SELECT
  f.id::text,
  f.run_id::text,
  f.last_detected_at::timestamptz,
  r.branch,
  COALESCE(r.trace_url, ''),
  r.created_at::timestamptz,
  COALESCE(r.completed_at::text, '')
FROM fleetgraph_findings f
LEFT JOIN fleetgraph_runs r ON r.id = f.run_id
WHERE f.workspace_id = '${workspaceId}'::uuid
  AND f.dedupe_key = 'stale-issue:${issueId}'
ORDER BY f.last_detected_at DESC
LIMIT 1;
`;
  const output = await runPsql(sql);
  const line = output.split(/\r?\n/).find((candidate) => candidate.includes('|'));
  if (!line) return null;
  const [id, run_id, last_detected_at, branch, trace_url, run_created_at, run_completed_at] = line.split('|');
  return { id, run_id, last_detected_at, branch, trace_url: trace_url || null, run_created_at, run_completed_at: run_completed_at || null };
}

async function createBrowserSession(sessionId, userId, workspaceId) {
  const sql = `
INSERT INTO sessions (id, user_id, workspace_id, expires_at, user_agent, ip_address)
VALUES ('${sessionId}', '${userId}'::uuid, '${workspaceId}'::uuid, now() + interval '1 hour', 'FleetGraph OVH latency evidence', '127.0.0.1')
ON CONFLICT (id) DO UPDATE
SET expires_at = EXCLUDED.expires_at,
    last_activity = now();
`;
  await runPsql(sql);
}

async function runPsql(sql) {
  const remoteCommand = [
    `cd ${shellQuote(config.remoteDir)}`,
    `docker compose -f ${shellQuote(config.composeFile)} exec -T postgres psql -U ship -d ship -t -A -F '|' -v ON_ERROR_STOP=1 -c ${shellQuote(sql)}`,
  ].join(' && ');
  const { stdout, stderr } = await execFileAsync('ssh', [config.sshTarget, remoteCommand], {
    maxBuffer: 1024 * 1024,
  });
  if (stderr.trim()) {
    process.stderr.write(stderr);
  }
  return stdout.trim();
}

async function captureModalScreenshot(sessionId, issueTitle, outputPath) {
  await mkdir(dirname(outputPath), { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 950 },
  });
  await context.addCookies([
    {
      name: 'session_id',
      value: sessionId,
      domain: new URL(config.baseUrl).hostname,
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      expires: Math.floor(Date.now() / 1000) + 60 * 60,
    },
  ]);
  const page = await context.newPage();
  try {
    await page.goto(`${config.baseUrl}/docs`, { waitUntil: 'networkidle', timeout: 30_000 });
    const targetText = page.getByText(issueTitle, { exact: true });
    await targetText.waitFor({ state: 'visible', timeout: 30_000 });
    const observedAt = new Date().toISOString();
    await page.screenshot({ path: outputPath, fullPage: true });
    return observedAt;
  } finally {
    await browser.close();
  }
}

function sanitizeActionItem(item) {
  if (!item) return null;
  return {
    id: item.id,
    title: item.title,
    accountability_type: item.accountability_type,
    accountability_target_id: item.accountability_target_id,
    target_title: item.target_title,
    fleetgraph_finding_id: item.fleetgraph_finding_id,
    fleetgraph_summary: item.fleetgraph_summary,
    fleetgraph_recommendation: item.fleetgraph_recommendation,
    fleetgraph_severity: item.fleetgraph_severity,
  };
}

async function readEnvFile(path) {
  try {
    const content = await readFile(path, 'utf8');
    return Object.fromEntries(
      content
        .split(/\r?\n/)
        .filter((line) => /^\s*[^#=]+=/.test(line))
        .map((line) => {
          const index = line.indexOf('=');
          const key = line.slice(0, index).trim();
          let value = line.slice(index + 1).trim();
          value = value.replace(/^"|"$/g, '').replace(/^'|'$/g, '');
          return [key, value];
        })
    );
  } catch {
    return {};
  }
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toRepoPath(path) {
  return path.replace(resolve('.'), '').replace(/^[/\\]/, '').replace(/\\/g, '/');
}
