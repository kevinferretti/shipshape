import type { PoolClient } from 'pg';
import { ShipApiError, ShipClient } from '@ship/sdk';
import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import { hashOAuthClientSecret } from './oauth-apps.js';
import { generateAccessToken, hashOAuthToken } from './oauth-flow.js';
import { assignIssueAssignee, IssueServiceError } from './issues.js';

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

export const FLEETGRAPH_AGENT_PUBLIC_API_SCOPES = [
  'documents:read',
  'issues:read',
  'issues:write',
  'sprints:read',
] as const;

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
  if (usePublicApiActionPath()) {
    return approveFleetGraphActionProposalViaPublicApi(params);
  }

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

  try {
    await assignIssueAssignee({
      workspaceId: proposal.workspace_id,
      issueId: proposal.target_document_id,
      assigneeId,
      actorUserId: approvedByUserId,
      automatedBy: 'fleetgraph',
      client,
    });
  } catch (error) {
    if (error instanceof IssueServiceError) {
      throw new FleetGraphActionError(error.statusCode, error.code, error.message);
    }
    throw error;
  }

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

async function approveFleetGraphActionProposalViaPublicApi(params: {
  workspaceId: string;
  userId: string;
  actionId: string;
}): Promise<FleetGraphActionProposal> {
  const client = await pool.connect();
  let proposal: FleetGraphActionProposal;
  let assigneeId: string;
  try {
    await client.query<never>('BEGIN');
    proposal = await lockPendingProposal(client, params.workspaceId, params.actionId);
    if (proposal.action_type !== 'assign_issue') {
      throw new FleetGraphActionError(400, 'UNSUPPORTED_ACTION', 'Unsupported FleetGraph action');
    }

    assigneeId = getPayloadString(proposal.payload, 'assignee_id') || proposal.target_user_id || '';
    if (!assigneeId) {
      throw new FleetGraphActionError(400, 'ASSIGNEE_REQUIRED', 'Choose an assignee before approving this action');
    }
    proposal = await reserveProposalForPublicApiExecution({
      client,
      workspaceId: params.workspaceId,
      userId: params.userId,
      proposal,
      assigneeId,
    });
    await client.query<never>('COMMIT');
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    await markProposalFailed(params.workspaceId, params.actionId, error);
    throw error;
  } finally {
    client.release();
  }

  let publicApiAssignmentSucceeded = false;
  try {
    const token = await createFleetGraphPublicApiToken({
      workspaceId: params.workspaceId,
      userId: params.userId,
      scopes: ['issues:write'],
    });
    const ship = new ShipClient({
      baseUrl: getFleetGraphPublicApiBaseUrl(),
      token,
    });

    await ship.issues.assign(proposal.target_document_id, { assignee_id: assigneeId });
    publicApiAssignmentSucceeded = true;
    const updated = await markProposalExecutedAfterPublicApiAssignment({
      workspaceId: params.workspaceId,
      userId: params.userId,
      proposal,
      assigneeId,
    });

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
    const translatedError = toFleetGraphPublicApiError(error);
    if (
      publicApiAssignmentSucceeded ||
      (translatedError instanceof FleetGraphActionError && translatedError.code === 'PRECONDITION_FAILED')
    ) {
      const reconciled = await reconcileProposalAfterPublicApiAssignment({
        workspaceId: params.workspaceId,
        userId: params.userId,
        proposal,
        assigneeId,
      });
      if (reconciled) {
        return reconciled;
      }
      if (publicApiAssignmentSucceeded) {
        throw translatedError;
      }
    }

    if (translatedError instanceof FleetGraphActionError && translatedError.statusCode < 500) {
      await releaseProposalReservation(params.workspaceId, params.actionId, translatedError);
    } else {
      await markProposalFailed(params.workspaceId, params.actionId, translatedError);
    }
    throw translatedError;
  }
}

async function reserveProposalForPublicApiExecution(params: {
  client: PoolClient;
  workspaceId: string;
  userId: string;
  proposal: FleetGraphActionProposal;
  assigneeId: string;
}): Promise<FleetGraphActionProposal> {
  const result = await params.client.query(
    `UPDATE fleetgraph_action_proposals
     SET status = 'approved',
         target_user_id = $3::uuid,
         payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{assignee_id}', to_jsonb(($3::uuid)::text), true),
         decided_by = $4,
         decided_at = now(),
         updated_at = now(),
         error = NULL
     WHERE id = $1
       AND workspace_id = $2
       AND status = 'pending'
     RETURNING *`,
    [params.proposal.id, params.workspaceId, params.assigneeId, params.userId]
  );
  if (result.rows.length === 0) {
    throw new FleetGraphActionError(409, 'ACTION_NOT_PENDING', 'FleetGraph action is no longer pending');
  }

  return normalizeProposal(result.rows[0]);
}

async function markProposalExecuted(params: {
  workspaceId: string;
  userId: string;
  proposal: FleetGraphActionProposal;
  assigneeId: string;
}): Promise<FleetGraphActionProposal> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');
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
         AND status = 'approved'
       RETURNING *`,
      [params.proposal.id, params.workspaceId, params.assigneeId, params.userId]
    );
    if (result.rows.length === 0) {
      throw new FleetGraphActionError(409, 'ACTION_NOT_PENDING', 'FleetGraph action is no longer pending');
    }

    if (params.proposal.finding_id) {
      await client.query<never>(
        `UPDATE fleetgraph_findings
         SET status = 'resolved',
             resolved_at = now(),
             resolved_by = $3,
             updated_at = now()
         WHERE id = $1
           AND workspace_id = $2
           AND status = 'open'`,
        [params.proposal.finding_id, params.workspaceId, params.userId]
      );
    }

    await client.query<never>('COMMIT');
    return normalizeProposal(result.rows[0]);
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function markProposalExecutedAfterPublicApiAssignment(params: {
  workspaceId: string;
  userId: string;
  proposal: FleetGraphActionProposal;
  assigneeId: string;
}): Promise<FleetGraphActionProposal> {
  try {
    return await markProposalExecuted(params);
  } catch (error) {
    if (await issueHasAssignee(params.workspaceId, params.proposal.target_document_id, params.assigneeId)) {
      return markProposalExecuted(params);
    }
    throw error;
  }
}

async function reconcileProposalAfterPublicApiAssignment(params: {
  workspaceId: string;
  userId: string;
  proposal: FleetGraphActionProposal;
  assigneeId: string;
}): Promise<FleetGraphActionProposal | null> {
  try {
    if (!await issueHasAssignee(params.workspaceId, params.proposal.target_document_id, params.assigneeId)) {
      return null;
    }

    return await markProposalExecuted(params);
  } catch (reconcileError) {
    const message = reconcileError instanceof Error ? reconcileError.message : String(reconcileError);
    await releaseProposalReservation(
      params.workspaceId,
      params.proposal.id,
      new FleetGraphActionError(409, 'PUBLIC_API_RECONCILIATION_PENDING', message)
    );
    return null;
  }
}

async function issueHasAssignee(
  workspaceId: string,
  issueId: string,
  assigneeId: string
): Promise<boolean> {
  const result = await pool.query(
    `SELECT 1
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       AND document_type = 'issue'
       AND archived_at IS NULL
       AND deleted_at IS NULL
       AND properties->>'assignee_id' = $3
     LIMIT 1`,
    [issueId, workspaceId, assigneeId]
  );

  return result.rows.length > 0;
}

async function releaseProposalReservation(
  workspaceId: string,
  actionId: string,
  error: FleetGraphActionError
): Promise<void> {
  await pool.query<never>(
    `UPDATE fleetgraph_action_proposals
     SET status = 'pending',
         decided_by = NULL,
         decided_at = NULL,
         error = $3,
         updated_at = now()
     WHERE id = $1
       AND workspace_id = $2
       AND status = 'approved'`,
    [actionId, workspaceId, error.message]
  ).catch(() => {});
}

export async function createFleetGraphPublicApiToken(params: {
  workspaceId: string;
  userId: string;
  scopes: string[];
}): Promise<string> {
  const clientId = fleetGraphAgentClientId(params.workspaceId);
  const appId = await ensureFleetGraphAgentOAuthApp({
    workspaceId: params.workspaceId,
    ownerUserId: params.userId,
    clientId,
  });

  const token = generateAccessToken();
  await pool.query<never>(
    `INSERT INTO oauth_access_tokens (token_hash, oauth_app_id, client_id, user_id, workspace_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + INTERVAL '5 minutes')`,
    [hashOAuthToken(token), appId, clientId, params.userId, params.workspaceId, params.scopes]
  );

  return token;
}

async function ensureFleetGraphAgentOAuthApp(params: {
  workspaceId: string;
  ownerUserId: string;
  clientId: string;
}): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO oauth_apps (
       workspace_id, owner_user_id, name, client_id, client_secret_hash,
       client_type, redirect_uris, requested_scopes
     )
     VALUES ($1, $2, 'FleetGraph Agent', $3, $4, 'confidential', $5, $6)
     ON CONFLICT (client_id) DO UPDATE SET
       client_type = 'confidential',
       client_secret_hash = EXCLUDED.client_secret_hash,
       requested_scopes = EXCLUDED.requested_scopes,
       updated_at = now()
     RETURNING id`,
    [
      params.workspaceId,
      params.ownerUserId,
      params.clientId,
      hashOAuthClientSecret(`fleetgraph-agent-token-mint-disabled:${params.workspaceId}`),
      ['https://ship.local/fleetgraph-agent/oauth-placeholder'],
      FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
    ]
  );

  const appId = result.rows[0]?.id;
  if (!appId) {
    throw new FleetGraphActionError(500, 'PUBLIC_API_TOKEN_ISSUE_FAILED', 'FleetGraph OAuth app could not be resolved');
  }

  return appId;
}

function usePublicApiActionPath(): boolean {
  return process.env.FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED === 'true';
}

function getFleetGraphPublicApiBaseUrl(): string {
  return process.env.FLEETGRAPH_PUBLIC_API_BASE_URL
    || process.env.SHIP_PUBLIC_API_BASE_URL
    || process.env.SHIP_URL
    || `http://localhost:${process.env.PORT || 3000}`;
}

export function fleetGraphAgentClientId(workspaceId: string): string {
  return `ship_oac_fleetgraph_agent_${workspaceId.replace(/-/g, '')}`;
}

function toFleetGraphPublicApiError(error: unknown): FleetGraphActionError | unknown {
  if (error instanceof ShipApiError) {
    const details = error.details;
    const serviceCode = details && typeof details === 'object' && !Array.isArray(details)
      ? details.service_code
      : undefined;
    const code = typeof serviceCode === 'string'
      ? serviceCode
      : error.code.toUpperCase();
    return new FleetGraphActionError(error.status, code, error.message);
  }
  return error;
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
       AND status IN ('pending', 'approved')`,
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
