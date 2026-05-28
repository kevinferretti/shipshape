import { pool } from '../db/client.js';
import { runFleetGraphChat } from '../services/fleetgraph.js';

type SmokeCase = {
  name: string;
  documentType: string;
  message: string;
};

const CASES: SmokeCase[] = [
  {
    name: 'weekly_plan_quality',
    documentType: 'weekly_plan',
    message: 'Assess this weekly plan for workload, specificity, and risks.',
  },
  {
    name: 'retro_evidence_check',
    documentType: 'weekly_retro',
    message: 'Does this retro provide evidence against the planned work?',
  },
  {
    name: 'director_project_risk_summary',
    documentType: 'project',
    message: 'Give me the director risk summary for this project.',
  },
  {
    name: 'director_program_risk_summary',
    documentType: 'program',
    message: 'Give me the portfolio risk rollup for this program.',
  },
  {
    name: 'contextual_issue_chat',
    documentType: 'issue',
    message: 'Who owns this issue and what is the next human decision?',
  },
];

async function main() {
  const workspaceId = process.env.FLEETGRAPH_SMOKE_WORKSPACE_ID || await getWorkspaceId();
  if (!workspaceId) {
    throw new Error('No active workspace found. Run db:seed or set FLEETGRAPH_SMOKE_WORKSPACE_ID.');
  }

  const actorUserId = process.env.FLEETGRAPH_SMOKE_USER_ID || await getWorkspaceUserId(workspaceId);
  if (!actorUserId) {
    throw new Error(`Workspace ${workspaceId} has no members. Set FLEETGRAPH_SMOKE_USER_ID.`);
  }

  const results = [];
  for (const smokeCase of CASES) {
    const document = await getDocument(workspaceId, smokeCase.documentType);
    if (!document) {
      results.push({
        name: smokeCase.name,
        document_type: smokeCase.documentType,
        skipped: true,
        reason: `No ${smokeCase.documentType} document found`,
      });
      continue;
    }

    const startedAt = Date.now();
    const result = await runFleetGraphChat({
      workspaceId,
      actorUserId,
      documentId: document.id,
      message: smokeCase.message,
    });

    results.push({
      name: smokeCase.name,
      document_type: smokeCase.documentType,
      document_id: document.id,
      document_title: document.title,
      run_id: result.run_id,
      use_case: result.use_case,
      branch: result.branch,
      trace_url: result.trace_url,
      proposed_actions_count: result.proposed_actions.length,
      token_usage: result.token_usage,
      duration_ms: Date.now() - startedAt,
    });
  }

  console.log(JSON.stringify({
    workspace_id: workspaceId,
    actor_user_id: actorUserId,
    results,
  }, null, 2));

  await pool.end();
  process.exit(0);
}

async function getWorkspaceId(): Promise<string | null> {
  const result = await pool.query(
    `SELECT id
     FROM workspaces
     WHERE archived_at IS NULL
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

async function getDocument(
  workspaceId: string,
  documentType: string
): Promise<{ id: string; title: string } | null> {
  const result = await pool.query(
    `SELECT id, title
     FROM documents
     WHERE workspace_id = $1
       AND document_type = $2
       AND archived_at IS NULL
       AND deleted_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [workspaceId, documentType]
  );
  const row = result.rows[0];
  return row ? { id: String(row.id), title: row.title || 'Untitled' } : null;
}

main().catch(async (error) => {
  console.error(error);
  await pool.end().catch(() => {});
  process.exit(1);
});
