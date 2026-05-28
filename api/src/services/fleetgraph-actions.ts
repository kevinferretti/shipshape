import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import { logDocumentChange } from '../utils/document-crud.js';

export type FleetGraphActionType = 'assign_issue';
export type FleetGraphActionStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'executed'
  | 'failed'
  | 'expired';

export interface FleetGraphActionProposalInput {
  workspaceId: string;
  runId: string;
  findingId?: string | null;
  actionType: FleetGraphActionType;
  targetDocumentId: string;
  targetUserId: string | null;
  payload: Record<string, unknown>;
  preconditions: Record<string, unknown>;
}

export interface FleetGraphActionProposal {
  id: string;
  workspace_id: string;
  run_id: string | null;
  finding_id: string | null;
  action_type: FleetGraphActionType;
  target_document_id: string;
  target_user_id: string | null;
  payload: Record<string, unknown>;
  preconditions: Record<string, unknown>;
  status: FleetGraphActionStatus;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export class FleetGraphActionError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'FleetGraphActionError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export async function createFleetGraphActionProposal(
  input: FleetGraphActionProposalInput
): Promise<FleetGraphActionProposal> {
  const result = await pool.query(
    `INSERT INTO fleetgraph_action_proposals (
       workspace_id, run_id, finding_id, action_type, target_document_id,
       target_user_id, payload, preconditions, status
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
     ON CONFLICT (workspace_id, action_type, target_document_id) WHERE status = 'pending'
     DO UPDATE SET
       run_id = EXCLUDED.run_id,
       finding_id = COALESCE(fleetgraph_action_proposals.finding_id, EXCLUDED.finding_id),
       target_user_id = EXCLUDED.target_user_id,
       payload = EXCLUDED.payload,
       preconditions = EXCLUDED.preconditions,
       error = NULL,
       updated_at = now()
     RETURNING *`,
    [
      input.workspaceId,
      input.runId,
      input.findingId ?? null,
      input.actionType,
      input.targetDocumentId,
      input.targetUserId,
      JSON.stringify(input.payload),
      JSON.stringify(input.preconditions),
    ]
  );

  return normalizeProposal(result.rows[0]);
}

export async function approveFleetGraphActionProposal(params: {
  workspaceId: string;
  userId: string;
  actionId: string;
}): Promise<FleetGraphActionProposal> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');

    const proposal = await lockPendingProposal(client, params.workspaceId, params.actionId);
    let updated: FleetGraphActionProposal;

    switch (proposal.action_type) {
      case 'assign_issue':
        updated = await executeAssignIssueProposal(client, proposal, params.userId);
        break;
      default:
        throw new FleetGraphActionError(400, 'UNSUPPORTED_ACTION', 'Unsupported FleetGraph action');
    }

    await client.query<never>('COMMIT');

    broadcastToUser(params.userId, 'fleetgraph:updated', {
      actionId: params.actionId,
      status: updated.status,
    });
    if (updated.target_user_id && updated.target_user_id !== params.userId) {
      broadcastToUser(updated.target_user_id, 'fleetgraph:updated', {
        actionId: params.actionId,
        status: updated.status,
      });
    }

    return updated;
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    await markProposalFailed(params.workspaceId, params.actionId, error);
    throw error;
  } finally {
    client.release();
  }
}

export async function rejectFleetGraphActionProposal(params: {
  workspaceId: string;
  userId: string;
  actionId: string;
}): Promise<FleetGraphActionProposal> {
  const result = await pool.query(
    `UPDATE fleetgraph_action_proposals
     SET status = 'rejected',
         decided_by = $3,
         decided_at = now(),
         updated_at = now(),
         error = NULL
     WHERE id = $1
       AND workspace_id = $2
       AND status = 'pending'
     RETURNING *`,
    [params.actionId, params.workspaceId, params.userId]
  );

  if (result.rows.length === 0) {
    throw new FleetGraphActionError(404, 'ACTION_NOT_FOUND', 'Pending FleetGraph action not found');
  }

  broadcastToUser(params.userId, 'fleetgraph:updated', {
    actionId: params.actionId,
    status: 'rejected',
  });

  return normalizeProposal(result.rows[0]);
}

async function lockPendingProposal(
  client: PoolClient,
  workspaceId: string,
  actionId: string
): Promise<FleetGraphActionProposal> {
  const result = await client.query(
    `SELECT *
     FROM fleetgraph_action_proposals
     WHERE id = $1
       AND workspace_id = $2
     FOR UPDATE`,
    [actionId, workspaceId]
  );

  if (result.rows.length === 0) {
    throw new FleetGraphActionError(404, 'ACTION_NOT_FOUND', 'FleetGraph action not found');
  }

  const proposal = normalizeProposal(result.rows[0]);
  if (proposal.status !== 'pending') {
    throw new FleetGraphActionError(409, 'ACTION_NOT_PENDING', 'FleetGraph action is no longer pending');
  }

  return proposal;
}

async function executeAssignIssueProposal(
  client: PoolClient,
  proposal: FleetGraphActionProposal,
  approvedByUserId: string
): Promise<FleetGraphActionProposal> {
  const assigneeId = getPayloadString(proposal.payload, 'assignee_id') || proposal.target_user_id;
  if (!assigneeId) {
    throw new FleetGraphActionError(400, 'ASSIGNEE_REQUIRED', 'Choose an assignee before approving this action');
  }

  const membershipResult = await client.query(
    `SELECT id
     FROM workspace_memberships
     WHERE workspace_id = $1
       AND user_id = $2`,
    [proposal.workspace_id, assigneeId]
  );
  if (membershipResult.rows.length === 0) {
    throw new FleetGraphActionError(400, 'ASSIGNEE_NOT_MEMBER', 'Assignee is not a member of this workspace');
  }

  const issueResult = await client.query(
    `SELECT id, title, properties
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       AND document_type = 'issue'
       AND archived_at IS NULL
       AND deleted_at IS NULL
     FOR UPDATE`,
    [proposal.target_document_id, proposal.workspace_id]
  );

  if (issueResult.rows.length === 0) {
    throw new FleetGraphActionError(404, 'ISSUE_NOT_FOUND', 'Issue for FleetGraph action was not found');
  }

  const issue = issueResult.rows[0];
  const currentProps = issue.properties || {};
  const currentAssignee = typeof currentProps.assignee_id === 'string' && currentProps.assignee_id
    ? currentProps.assignee_id
    : null;

  if (currentAssignee) {
    throw new FleetGraphActionError(409, 'PRECONDITION_FAILED', 'Issue already has an assignee');
  }

  const newProps = {
    ...currentProps,
    assignee_id: assigneeId,
  };

  await client.query(
    `UPDATE documents
     SET properties = $3,
         updated_at = now()
     WHERE id = $1
       AND workspace_id = $2`,
    [proposal.target_document_id, proposal.workspace_id, JSON.stringify(newProps)]
  );

  await logDocumentChange(
    proposal.target_document_id,
    'assignee_id',
    currentAssignee,
    assigneeId,
    approvedByUserId,
    'fleetgraph',
    client
  );

  const result = await client.query(
    `UPDATE fleetgraph_action_proposals
     SET status = 'executed',
         target_user_id = $3::uuid,
         payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{assignee_id}', to_jsonb(($3::uuid)::text), true),
         decided_by = $4,
         decided_at = now(),
         executed_at = now(),
         updated_at = now(),
         error = NULL
     WHERE id = $1
       AND workspace_id = $2
     RETURNING *`,
    [proposal.id, proposal.workspace_id, assigneeId, approvedByUserId]
  );

  if (proposal.finding_id) {
    await client.query<never>(
      `UPDATE fleetgraph_findings
       SET status = 'resolved',
           resolved_at = now(),
           resolved_by = $3,
           updated_at = now()
       WHERE id = $1
         AND workspace_id = $2
         AND status = 'open'`,
      [proposal.finding_id, proposal.workspace_id, approvedByUserId]
    );
  }

  return normalizeProposal(result.rows[0]);
}

async function markProposalFailed(
  workspaceId: string,
  actionId: string,
  error: unknown
): Promise<void> {
  if (error instanceof FleetGraphActionError && error.statusCode < 500) return;

  const message = error instanceof Error ? error.message : String(error);
  await pool.query<never>(
    `UPDATE fleetgraph_action_proposals
     SET status = 'failed',
         error = $3,
         updated_at = now()
     WHERE id = $1
       AND workspace_id = $2
       AND status = 'pending'`,
    [actionId, workspaceId, message]
  ).catch(() => {});
}

function getPayloadString(payload: Record<string, unknown>, key: string): string | null {
  const value = payload[key];
  return typeof value === 'string' && value.trim() ? value : null;
}

function normalizeProposal(row: Record<string, unknown>): FleetGraphActionProposal {
  return {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    run_id: row.run_id ? String(row.run_id) : null,
    finding_id: row.finding_id ? String(row.finding_id) : null,
    action_type: row.action_type as FleetGraphActionType,
    target_document_id: String(row.target_document_id),
    target_user_id: row.target_user_id ? String(row.target_user_id) : null,
    payload: normalizeJsonObject(row.payload),
    preconditions: normalizeJsonObject(row.preconditions),
    status: row.status as FleetGraphActionStatus,
    error: row.error ? String(row.error) : null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  };
}

function normalizeJsonObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}
