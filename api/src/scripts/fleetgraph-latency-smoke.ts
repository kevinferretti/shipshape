import { randomUUID } from 'crypto';
import { pool } from '../db/client.js';
import { runSchedulerOnce } from '../services/fleetgraph-scheduler.js';

const MAX_LATENCY_MS = 5 * 60 * 1000;
const POLL_MS = 30 * 1000;

async function main() {
  const workspaceId = process.env.FLEETGRAPH_LATENCY_WORKSPACE_ID || await getFirstPollingWorkspaceId();
  if (!workspaceId) {
    throw new Error('No polling-enabled workspace found. Set FLEETGRAPH_LATENCY_WORKSPACE_ID.');
  }

  const creatorId = await getWorkspaceUserId(workspaceId);
  if (!creatorId) {
    throw new Error(`Workspace ${workspaceId} has no members to create latency smoke issue.`);
  }

  const issueId = randomUUID();
  const title = `FleetGraph latency smoke ${new Date().toISOString()}`;
  const eventStartedAt = Date.now();

  await pool.query(
    `INSERT INTO documents (
       id, workspace_id, document_type, title, properties, content, created_by, visibility
     )
     VALUES ($1, $2, 'issue', $3, $4, $5, $6, 'workspace')`,
    [
      issueId,
      workspaceId,
      title,
      JSON.stringify({ state: 'backlog', priority: 'urgent', assignee_id: null, source: 'internal' }),
      JSON.stringify({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'FleetGraph latency smoke fixture.' }] }],
      }),
      creatorId,
    ]
  );

  const deadline = eventStartedAt + MAX_LATENCY_MS;
  let finding = null;
  let attempts = 0;

  while (Date.now() <= deadline) {
    attempts += 1;
    await runSchedulerOnce();
    finding = await getFinding(workspaceId, issueId);
    if (finding) break;
    await sleep(POLL_MS);
  }

  if (!finding) {
    throw new Error(`FleetGraph latency smoke failed: no finding surfaced within ${MAX_LATENCY_MS / 1000}s for issue ${issueId}`);
  }

  const elapsedMs = new Date(finding.last_detected_at).getTime() - eventStartedAt;
  if (elapsedMs > MAX_LATENCY_MS) {
    throw new Error(`FleetGraph latency smoke exceeded target: ${elapsedMs}ms > ${MAX_LATENCY_MS}ms`);
  }

  console.log(JSON.stringify({
    workspace_id: workspaceId,
    issue_id: issueId,
    finding_id: finding.id,
    run_id: finding.run_id,
    branch: finding.branch,
    trace_url: finding.trace_url,
    attempts,
    event_started_at: new Date(eventStartedAt).toISOString(),
    last_detected_at: finding.last_detected_at,
    elapsed_ms: elapsedMs,
    target_ms: MAX_LATENCY_MS,
  }, null, 2));

  await pool.end();
  process.exit(0);
}

async function getFirstPollingWorkspaceId(): Promise<string | null> {
  const result = await pool.query(
    `SELECT id
     FROM workspaces
     WHERE archived_at IS NULL
       AND fleetgraph_polling_enabled IS TRUE
     ORDER BY created_at ASC
     LIMIT 1`
  );
  return result.rows[0]?.id ? String(result.rows[0].id) : null;
}

async function getWorkspaceUserId(workspaceId: string): Promise<string | null> {
  const result = await pool.query(
    `SELECT user_id
     FROM workspace_memberships
     WHERE workspace_id = $1
     ORDER BY role = 'admin' DESC, created_at ASC
     LIMIT 1`,
    [workspaceId]
  );
  return result.rows[0]?.user_id ? String(result.rows[0].user_id) : null;
}

async function getFinding(workspaceId: string, issueId: string) {
  const result = await pool.query(
    `SELECT f.id, f.run_id, f.last_detected_at, r.branch, r.trace_url
     FROM fleetgraph_findings f
     LEFT JOIN fleetgraph_runs r ON r.id = f.run_id
     WHERE f.workspace_id = $1
       AND f.dedupe_key = $2
       AND f.status = 'open'
     ORDER BY f.last_detected_at DESC
     LIMIT 1`,
    [workspaceId, `unowned-high-priority-issue:${issueId}`]
  );
  return result.rows[0] ?? null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch(async (error) => {
  console.error(error);
  await pool.end().catch(() => {});
  process.exit(1);
});
