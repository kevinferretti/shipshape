import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { logDocumentChange } from '../utils/document-crud.js';

export class IssueServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'IssueServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type AssignIssueInput = {
  workspaceId: string;
  issueId: string;
  assigneeId: string;
  actorUserId: string;
  automatedBy?: string | null;
  publicOnly?: boolean;
  client?: PoolClient;
};

export type AssignedIssue = {
  id: string;
  title: string;
  assignee_id: string;
  updated_at: string;
};

export async function assignIssueAssignee(input: AssignIssueInput): Promise<AssignedIssue> {
  if (input.client) {
    return assignIssueAssigneeWithClient(input.client, input);
  }

  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');
    const issue = await assignIssueAssigneeWithClient(client, input);
    await client.query<never>('COMMIT');
    return issue;
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function assignIssueAssigneeWithClient(
  client: PoolClient,
  input: AssignIssueInput
): Promise<AssignedIssue> {
  const membershipResult = await client.query(
    `SELECT id
     FROM workspace_memberships
     WHERE workspace_id = $1
       AND user_id = $2`,
    [input.workspaceId, input.assigneeId]
  );
  if (membershipResult.rows.length === 0) {
    throw new IssueServiceError(400, 'ASSIGNEE_NOT_MEMBER', 'Assignee is not a member of this workspace');
  }

  const issueResult = await client.query(
    `SELECT id, title, properties
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       AND document_type = 'issue'
       AND ($3::boolean = FALSE OR visibility = 'workspace')
       AND archived_at IS NULL
       AND deleted_at IS NULL
     FOR UPDATE`,
    [input.issueId, input.workspaceId, input.publicOnly === true]
  );

  if (issueResult.rows.length === 0) {
    throw new IssueServiceError(404, 'ISSUE_NOT_FOUND', 'Issue was not found');
  }

  const issue = issueResult.rows[0];
  const currentProps = issue.properties || {};
  const currentAssignee = typeof currentProps.assignee_id === 'string' && currentProps.assignee_id
    ? currentProps.assignee_id
    : null;

  if (currentAssignee) {
    throw new IssueServiceError(409, 'PRECONDITION_FAILED', 'Issue already has an assignee');
  }

  const newProps = {
    ...currentProps,
    assignee_id: input.assigneeId,
  };

  const updateResult = await client.query(
    `UPDATE documents
     SET properties = $3,
         updated_at = now()
     WHERE id = $1
       AND workspace_id = $2
     RETURNING id, title, properties->>'assignee_id' AS assignee_id, updated_at`,
    [input.issueId, input.workspaceId, JSON.stringify(newProps)]
  );

  await logDocumentChange(
    input.issueId,
    'assignee_id',
    currentAssignee,
    input.assigneeId,
    input.actorUserId,
    input.automatedBy ?? undefined,
    client
  );

  const updated = updateResult.rows[0];
  return {
    id: updated.id,
    title: updated.title,
    assignee_id: updated.assignee_id,
    updated_at: updated.updated_at instanceof Date ? updated.updated_at.toISOString() : String(updated.updated_at),
  };
}
