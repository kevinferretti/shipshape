import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../db/client.js';
import { inProcessEventBus } from '../platform/events/InProcessEventBus.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { PlatformEvent } from '../platform/events/EventRegistry.js';
import {
  getBelongsToAssociations,
  getBelongsToAssociationsBatch,
  getTimestampUpdates,
  logDocumentChange,
  type BelongsToEntry,
} from '../utils/document-crud.js';
import type { StableDocumentCursor } from '../platform/pagination/cursor.js';

export class IssueServiceError extends Error {
  statusCode: number;
  code: string;
  details: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'IssueServiceError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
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
  workspace_id?: string;
  ticket_number?: number | null;
  assignee_id: string;
  updated_at: string;
};

export const PUBLIC_ISSUE_STATES = [
  'triage',
  'backlog',
  'todo',
  'in_progress',
  'in_review',
  'done',
  'cancelled',
] as const;

export const PUBLIC_ISSUE_PRIORITIES = [
  'urgent',
  'high',
  'medium',
  'low',
  'none',
] as const;

export type PublicIssueState = typeof PUBLIC_ISSUE_STATES[number];
export type PublicIssuePriority = typeof PUBLIC_ISSUE_PRIORITIES[number];

type IncompleteChildIssue = {
  id: string;
  title: string;
  ticket_number: number | null;
  state: string | null;
};

let eventBus: IEventBus = inProcessEventBus;

export type PublicIssue = {
  id: string;
  title: string;
  state: PublicIssueState;
  priority: PublicIssuePriority;
  assignee_id: string | null;
  estimate: number | null;
  source: string;
  ticket_number: number | null;
  display_id: string | null;
  content: unknown;
  belongs_to: BelongsToEntry[];
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  reopened_at: string | null;
};

export type ListPublicIssuesInput = {
  workspaceId: string;
  limit: number;
  cursor?: StableDocumentCursor;
  state?: PublicIssueState;
  priority?: PublicIssuePriority;
  assigneeId?: string | null;
};

export type ListPublicIssuesResult = {
  issues: PublicIssue[];
  nextCursorSource: StableDocumentCursor | null;
};

export type CreatePublicIssueInput = {
  workspaceId: string;
  actorUserId: string;
  automatedBy?: string | null;
  title: string;
  state: PublicIssueState;
  priority: PublicIssuePriority;
  assigneeId?: string | null;
  estimate?: number | null;
  content?: unknown;
  belongsTo?: BelongsToEntry[];
};

export type UpdatePublicIssueInput = {
  workspaceId: string;
  issueId: string;
  actorUserId: string;
  automatedBy?: string | null;
  expectedUpdatedAt?: string;
  title?: string;
  state?: PublicIssueState;
  priority?: PublicIssuePriority;
  assigneeId?: string | null;
  estimate?: number | null;
  content?: unknown;
  belongsTo?: BelongsToEntry[];
};

export type UpdatePublicIssueStatusInput = {
  workspaceId: string;
  issueId: string;
  actorUserId: string;
  automatedBy?: string | null;
  state: PublicIssueState;
};

export type CommittedIssueEventsInput = {
  workspaceId: string;
  actorUserId: string | null;
  row: any;
  belongsTo?: BelongsToEntry[];
  previousState?: PublicIssueState | string | null;
  previousAssigneeId?: string | null;
};

export class PublicIssueService {
  static setEventBusForTesting(bus: IEventBus): void {
    eventBus = bus;
  }

  static resetEventBusForTesting(): void {
    eventBus = inProcessEventBus;
  }

  static async list(input: ListPublicIssuesInput): Promise<ListPublicIssuesResult> {
    const params: unknown[] = [input.workspaceId];
    let query = publicIssueSelectSql(`
      WHERE d.workspace_id = $1
        AND d.document_type = 'issue'
        AND d.visibility = 'workspace'
        AND d.archived_at IS NULL
        AND d.deleted_at IS NULL
    `);

    if (input.state) {
      params.push(input.state);
      query += ` AND d.properties->>'state' = $${params.length}`;
    }

    if (input.priority) {
      params.push(input.priority);
      query += ` AND d.properties->>'priority' = $${params.length}`;
    }

    if (input.assigneeId !== undefined) {
      if (input.assigneeId === null) {
        query += ` AND (d.properties->>'assignee_id' IS NULL OR d.properties->>'assignee_id' = '')`;
      } else {
        params.push(input.assigneeId);
        query += ` AND d.properties->>'assignee_id' = $${params.length}`;
      }
    }

    if (input.cursor) {
      params.push(input.cursor.timestamp, input.cursor.id);
      query += ` AND (d.created_at, d.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }

    params.push(input.limit + 1);
    query += ` ORDER BY d.created_at DESC, d.id DESC LIMIT $${params.length}`;

    const result = await pool.query(query, params);
    const rows = result.rows.slice(0, input.limit);
    const associations = await getBelongsToAssociationsBatch(rows.map((row) => row.id));
    const issues = rows.map((row) => toPublicIssue(row, associations.get(row.id) ?? []));
    const extra = result.rows[input.limit];

    return {
      issues,
      nextCursorSource: extra ? toCursor(rows.at(-1) ?? extra) : null,
    };
  }

  static async get(input: { workspaceId: string; issueId: string }): Promise<PublicIssue | null> {
    const result = await pool.query(
      publicIssueSelectSql(`
        WHERE d.id = $1
          AND d.workspace_id = $2
          AND d.document_type = 'issue'
          AND d.visibility = 'workspace'
          AND d.archived_at IS NULL
          AND d.deleted_at IS NULL
      `),
      [input.issueId, input.workspaceId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return toPublicIssue(result.rows[0], await getBelongsToAssociations(input.issueId));
  }

  static async create(input: CreatePublicIssueInput): Promise<PublicIssue> {
    const client = await pool.connect();
    let issue: PublicIssue | null = null;
    try {
      await client.query<never>('BEGIN');
      await validateAssignee(client, input.workspaceId, input.assigneeId);
      await validateAssociations(client, input.workspaceId, input.belongsTo ?? []);

      const ticketNumber = await nextIssueTicketNumber(client, input.workspaceId);
      const properties = {
        state: input.state,
        priority: input.priority,
        source: 'external',
        assignee_id: input.assigneeId ?? null,
        estimate: input.estimate ?? null,
        rejection_reason: null,
      };

      const created = await client.query(
        `INSERT INTO documents (
           workspace_id, document_type, title, content, properties, ticket_number, visibility, created_by
         )
         VALUES ($1, 'issue', $2, COALESCE($3::jsonb, '{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb), $4, $5, 'workspace', $6)
         RETURNING *`,
        [
          input.workspaceId,
          input.title,
          input.content === undefined ? null : JSON.stringify(input.content),
          JSON.stringify(properties),
          ticketNumber,
          input.actorUserId,
        ]
      );

      const issueId = created.rows[0].id;
      await replaceAssociations(client, issueId, input.belongsTo ?? []);
      await client.query<never>('COMMIT');

      issue = toPublicIssue(created.rows[0], await getBelongsToAssociations(issueId));
      await publishEvent(buildIssueCreatedEvent(input.workspaceId, issue));
      return issue;
    } catch (error) {
      await client.query<never>('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  static async update(input: UpdatePublicIssueInput): Promise<PublicIssue> {
    return updatePublicIssue(input);
  }

  static async updateStatus(input: UpdatePublicIssueStatusInput): Promise<PublicIssue> {
    return updatePublicIssue({
      workspaceId: input.workspaceId,
      issueId: input.issueId,
      actorUserId: input.actorUserId,
      automatedBy: input.automatedBy,
      state: input.state,
    });
  }

  static async publishCommittedCreate(input: {
    workspaceId: string;
    row: any;
    belongsTo?: BelongsToEntry[];
  }): Promise<void> {
    const issue = toPublicIssue(input.row, input.belongsTo ?? []);
    await publishEvent(buildIssueCreatedEvent(input.workspaceId, issue));
  }

  static async publishCommittedEvents(input: CommittedIssueEventsInput): Promise<void> {
    const belongsTo = input.belongsTo ?? await getBelongsToAssociations(input.row.id);
    const issue = toPublicIssue(input.row, belongsTo);
    const currentState = issue.state;
    const previousState = normalizeIssueState(input.previousState);
    if (previousState && previousState !== currentState) {
      await publishEvent(buildIssueStatusChangedEvent(
        { workspaceId: input.workspaceId, actorUserId: input.actorUserId },
        issue,
        { previousStatus: previousState, status: currentState }
      ));
    }

    const currentAssigneeId = issue.assignee_id ?? null;
    const previousAssigneeId = input.previousAssigneeId ?? null;
    if (input.previousAssigneeId !== undefined && previousAssigneeId !== currentAssigneeId) {
      await publishEvent(buildIssueAssignedEvent(
        { workspaceId: input.workspaceId, actorUserId: input.actorUserId },
        issue,
        previousAssigneeId,
        currentAssigneeId
      ));
    }
  }
}

export async function assignIssueAssignee(input: AssignIssueInput): Promise<AssignedIssue> {
  if (input.client) {
    return assignIssueAssigneeWithClient(input.client, input);
  }

  const client = await pool.connect();
  let issue: AssignedIssue | null = null;
  try {
    await client.query<never>('BEGIN');
    issue = await assignIssueAssigneeWithClient(client, input);
    await client.query<never>('COMMIT');
    await publishEvent(buildIssueAssignedEvent(input, issue));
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
     RETURNING id, workspace_id, title, ticket_number, properties->>'assignee_id' AS assignee_id, updated_at`,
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
    workspace_id: updated.workspace_id,
    ticket_number: typeof updated.ticket_number === 'number' ? updated.ticket_number : null,
    assignee_id: updated.assignee_id,
    updated_at: updated.updated_at instanceof Date ? updated.updated_at.toISOString() : String(updated.updated_at),
  };
}

async function updatePublicIssue(input: UpdatePublicIssueInput): Promise<PublicIssue> {
  const client = await pool.connect();
  let statusChange: { previousStatus: PublicIssueState; status: PublicIssueState } | null = null;
  let assigneeChange: { previousAssigneeId: string | null; assigneeId: string | null } | null = null;
  try {
    await client.query<never>('BEGIN');

    const existing = await client.query(
      `SELECT *
       FROM documents
       WHERE id = $1
         AND workspace_id = $2
         AND document_type = 'issue'
         AND visibility = 'workspace'
         AND archived_at IS NULL
         AND deleted_at IS NULL
       FOR UPDATE`,
      [input.issueId, input.workspaceId]
    );

    if (existing.rows.length === 0) {
      throw new IssueServiceError(404, 'ISSUE_NOT_FOUND', 'Issue was not found');
    }

    await validateAssignee(client, input.workspaceId, input.assigneeId);
    if (input.belongsTo !== undefined) {
      await validateAssociations(client, input.workspaceId, input.belongsTo);
    }

    const row = existing.rows[0];
    if (input.expectedUpdatedAt !== undefined && toIso(row.updated_at) !== input.expectedUpdatedAt) {
      throw new IssueServiceError(
        409,
        'STALE_ISSUE_UPDATE',
        'Issue was updated after it was read; fetch the latest issue before updating',
        {
          expected_updated_at: input.expectedUpdatedAt,
          actual_updated_at: toIso(row.updated_at),
        }
      );
    }

    const currentProps = row.properties || {};
    const isClosingIssue = input.state === 'done' || input.state === 'cancelled';
    const wasNotClosed = currentProps.state !== 'done' && currentProps.state !== 'cancelled';
    if (isClosingIssue && wasNotClosed) {
      await assertNoIncompleteChildren(client, input.issueId, input.workspaceId);
    }

    const newProps = { ...currentProps };
    const updates: string[] = [];
    const values: unknown[] = [];
    const changes: Array<{ field: string; oldValue: string | null; newValue: string | null }> = [];
    let paramIndex = 1;
    let propsChanged = false;

    if (input.title !== undefined && input.title !== row.title) {
      updates.push(`title = $${paramIndex++}`);
      values.push(input.title);
      changes.push({ field: 'title', oldValue: row.title, newValue: input.title });
    }

    if (input.content !== undefined && JSON.stringify(input.content) !== JSON.stringify(row.content ?? null)) {
      updates.push(`content = $${paramIndex++}::jsonb`);
      values.push(JSON.stringify(input.content));
      changes.push({
        field: 'content',
        oldValue: row.content === undefined || row.content === null ? null : JSON.stringify(row.content),
        newValue: JSON.stringify(input.content),
      });
    }

    if (input.state !== undefined && input.state !== (currentProps.state ?? 'backlog')) {
      statusChange = {
        previousStatus: currentProps.state || 'backlog',
        status: input.state,
      };
      for (const [column, expression] of Object.entries(getTimestampUpdates(currentProps.state || null, input.state))) {
        updates.push(`${column} = ${expression}`);
      }
      newProps.state = input.state;
      propsChanged = true;
      changes.push({ field: 'state', oldValue: currentProps.state || null, newValue: input.state });
    }

    if (input.priority !== undefined && input.priority !== (currentProps.priority ?? 'medium')) {
      newProps.priority = input.priority;
      propsChanged = true;
      changes.push({ field: 'priority', oldValue: currentProps.priority || null, newValue: input.priority });
    }

    if (input.assigneeId !== undefined && input.assigneeId !== (currentProps.assignee_id ?? null)) {
      assigneeChange = {
        previousAssigneeId: currentProps.assignee_id || null,
        assigneeId: input.assigneeId,
      };
      newProps.assignee_id = input.assigneeId;
      propsChanged = true;
      changes.push({
        field: 'assignee_id',
        oldValue: currentProps.assignee_id || null,
        newValue: input.assigneeId,
      });
    }

    if (input.estimate !== undefined && input.estimate !== (currentProps.estimate ?? null)) {
      newProps.estimate = input.estimate;
      propsChanged = true;
      changes.push({
        field: 'estimate',
        oldValue: currentProps.estimate === undefined || currentProps.estimate === null ? null : String(currentProps.estimate),
        newValue: input.estimate === null ? null : String(input.estimate),
      });
    }

    let associationsChanged = false;
    if (input.belongsTo !== undefined) {
      const currentAssociations = await getBelongsToAssociations(input.issueId);
      const oldKey = associationKey(currentAssociations);
      const newKey = associationKey(input.belongsTo);
      associationsChanged = oldKey !== newKey;
      if (associationsChanged) {
        changes.push({
          field: 'belongs_to',
          oldValue: JSON.stringify(currentAssociations),
          newValue: JSON.stringify(input.belongsTo),
        });
      }
    }

    if (propsChanged) {
      updates.push(`properties = $${paramIndex++}`);
      values.push(JSON.stringify(newProps));
    }

    if (updates.length === 0 && !associationsChanged) {
      throw new IssueServiceError(400, 'NO_FIELDS_TO_UPDATE', 'No fields to update');
    }

    for (const change of changes) {
      await logDocumentChange(
        input.issueId,
        change.field,
        change.oldValue,
        change.newValue,
        input.actorUserId,
        input.automatedBy ?? undefined,
        client
      );
    }

    if (updates.length > 0) {
      updates.push('updated_at = now()');
      await client.query(
        `UPDATE documents
         SET ${updates.join(', ')}
         WHERE id = $${paramIndex} AND workspace_id = $${paramIndex + 1}`,
        [...values, input.issueId, input.workspaceId]
      );
    }

    if (associationsChanged && input.belongsTo) {
      await replaceAssociations(client, input.issueId, input.belongsTo);
    }

    const updated = await client.query(
      publicIssueSelectSql(`
        WHERE d.id = $1
          AND d.workspace_id = $2
          AND d.document_type = 'issue'
      `),
      [input.issueId, input.workspaceId]
    );

    await client.query<never>('COMMIT');
    const issue = toPublicIssue(updated.rows[0], await getBelongsToAssociations(input.issueId));
    if (assigneeChange) {
      await publishEvent(buildIssueAssignedEvent({
        workspaceId: input.workspaceId,
        actorUserId: input.actorUserId,
        automatedBy: input.automatedBy,
      }, issue, assigneeChange.previousAssigneeId, assigneeChange.assigneeId));
    }
    if (statusChange) {
      await publishEvent(buildIssueStatusChangedEvent(input, issue, statusChange));
    }
    return issue;
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function nextIssueTicketNumber(client: PoolClient, workspaceId: string): Promise<number> {
  const workspaceIdHex = workspaceId.replace(/-/g, '').substring(0, 15);
  await client.query('SELECT pg_advisory_xact_lock($1)', [parseInt(workspaceIdHex, 16)]);
  const result = await client.query(
    `SELECT COALESCE(MAX(ticket_number), 0) + 1 AS next_number
     FROM documents
     WHERE workspace_id = $1 AND document_type = 'issue'`,
    [workspaceId]
  );
  return Number(result.rows[0].next_number);
}

async function validateAssignee(
  client: PoolClient,
  workspaceId: string,
  assigneeId: string | null | undefined
): Promise<void> {
  if (!assigneeId) {
    return;
  }

  const result = await client.query(
    `SELECT id
     FROM workspace_memberships
     WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, assigneeId]
  );

  if (result.rows.length === 0) {
    throw new IssueServiceError(400, 'ASSIGNEE_NOT_MEMBER', 'Assignee is not a member of this workspace');
  }
}

async function assertNoIncompleteChildren(
  client: PoolClient,
  issueId: string,
  workspaceId: string
): Promise<void> {
  const childrenResult = await client.query<IncompleteChildIssue>(
    `SELECT d.id, d.title, d.ticket_number, d.properties->>'state' AS state
     FROM documents d
     JOIN document_associations da ON da.document_id = d.id
     WHERE da.related_id = $1
       AND da.relationship_type = 'parent'
       AND d.workspace_id = $2
       AND d.document_type = 'issue'`,
    [issueId, workspaceId]
  );

  const incompleteChildren = childrenResult.rows.filter(
    child => child.state !== 'done' && child.state !== 'cancelled'
  );

  if (incompleteChildren.length === 0) {
    return;
  }

  throw new IssueServiceError(
    409,
    'incomplete_children',
    `This issue has ${incompleteChildren.length} incomplete sub-issue(s). Close or orphan child issues before closing the parent issue.`,
    {
      incomplete_children: incompleteChildren.map(child => ({
        id: child.id,
        title: child.title,
        ticket_number: child.ticket_number,
        state: child.state,
      })),
    }
  );
}

async function validateAssociations(
  client: PoolClient,
  workspaceId: string,
  associations: BelongsToEntry[]
): Promise<void> {
  for (const association of associations) {
    const expectedType = association.type === 'parent' ? 'issue' : association.type;
    const result = await client.query(
      `SELECT id
       FROM documents
       WHERE id = $1
         AND workspace_id = $2
         AND document_type = $3
         AND visibility = 'workspace'
         AND archived_at IS NULL
         AND deleted_at IS NULL`,
      [association.id, workspaceId, expectedType]
    );

    if (result.rows.length === 0) {
      throw new IssueServiceError(400, 'INVALID_ASSOCIATION', `Associated ${association.type} was not found`);
    }
  }
}

async function replaceAssociations(
  client: PoolClient,
  issueId: string,
  associations: BelongsToEntry[]
): Promise<void> {
  await client.query<never>('DELETE FROM document_associations WHERE document_id = $1', [issueId]);
  for (const association of associations) {
    await client.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES ($1, $2, $3)
       ON CONFLICT (document_id, related_id, relationship_type) DO NOTHING`,
      [issueId, association.id, association.type]
    );
  }
}

function associationKey(associations: BelongsToEntry[]): string {
  return associations
    .map((association) => `${association.type}:${association.id}`)
    .sort()
    .join(',');
}

function publicIssueSelectSql(whereClause: string): string {
  return `
    SELECT d.id, d.title, d.content, d.properties, d.ticket_number, d.created_at, d.updated_at,
           d.started_at, d.completed_at, d.cancelled_at, d.reopened_at,
           to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
    FROM documents d
    ${whereClause}
  `;
}

function toPublicIssue(row: any, belongsTo: BelongsToEntry[]): PublicIssue {
  const props = row.properties || {};
  const ticketNumber = typeof row.ticket_number === 'number' ? row.ticket_number : null;
  return {
    id: row.id,
    title: row.title,
    state: props.state || 'backlog',
    priority: props.priority || 'medium',
    assignee_id: props.assignee_id || null,
    estimate: props.estimate ?? null,
    source: props.source || 'internal',
    ticket_number: ticketNumber,
    display_id: ticketNumber === null ? null : `#${ticketNumber}`,
    content: row.content ?? null,
    belongs_to: belongsTo,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    started_at: row.started_at ? toIso(row.started_at) : null,
    completed_at: row.completed_at ? toIso(row.completed_at) : null,
    cancelled_at: row.cancelled_at ? toIso(row.cancelled_at) : null,
    reopened_at: row.reopened_at ? toIso(row.reopened_at) : null,
  };
}

function toCursor(row: any): StableDocumentCursor {
  return {
    id: row.id,
    timestamp: row.created_at_cursor ?? toIso(row.created_at),
  };
}

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function normalizeIssueState(value: PublicIssueState | string | null | undefined): PublicIssueState | null {
  if (typeof value !== 'string') {
    return null;
  }
  return PUBLIC_ISSUE_STATES.includes(value as PublicIssueState) ? value as PublicIssueState : null;
}

function buildIssueCreatedEvent(workspaceId: string, issue: PublicIssue): PlatformEvent {
  const occurredAt = issue.created_at;
  return {
    id: uuidv4(),
    type: 'issue.created',
    schema_version: 1,
    occurred_at: occurredAt,
    data: {
      issue: toIssueReference(workspaceId, issue),
    },
  };
}

function buildIssueAssignedEvent(
  input: { workspaceId: string; actorUserId: string | null; automatedBy?: string | null },
  issue: AssignedIssue | PublicIssue,
  previousAssigneeId: string | null = null,
  assigneeId: string | null = 'assignee_id' in issue ? issue.assignee_id : null
): PlatformEvent {
  const assignedAt = 'updated_at' in issue ? toIso(issue.updated_at) : new Date().toISOString();
  return {
    id: uuidv4(),
    type: 'issue.assigned',
    schema_version: 1,
    occurred_at: assignedAt,
    data: {
      issue: {
        id: issue.id,
        workspace_id: input.workspaceId,
        title: issue.title,
        ticket_number: typeof issue.ticket_number === 'number' ? issue.ticket_number : null,
      },
      previous_assignee_id: previousAssigneeId,
      assignee_id: assigneeId,
      assigned_by: input.actorUserId,
      assigned_at: assignedAt,
    },
  };
}

function buildIssueStatusChangedEvent(
  input: { workspaceId: string; actorUserId: string | null },
  issue: PublicIssue,
  change: { previousStatus: PublicIssueState; status: PublicIssueState }
): PlatformEvent {
  const changedAt = issue.updated_at;
  return {
    id: uuidv4(),
    type: 'issue.status_changed',
    schema_version: 1,
    occurred_at: changedAt,
    data: {
      issue: {
        id: issue.id,
        workspace_id: input.workspaceId,
        title: issue.title,
        ticket_number: issue.ticket_number,
      },
      previous_status: change.previousStatus,
      status: change.status,
      changed_by: input.actorUserId,
      changed_at: changedAt,
    },
  };
}

function toIssueReference(workspaceId: string, issue: PublicIssue) {
  return {
    id: issue.id,
    workspace_id: workspaceId,
    title: issue.title,
    ticket_number: issue.ticket_number,
    state: issue.state,
    priority: issue.priority === 'none' ? null : issue.priority,
    assignee_id: issue.assignee_id,
    sprint_id: issue.belongs_to.find((association) => association.type === 'sprint')?.id ?? null,
    project_id: issue.belongs_to.find((association) => association.type === 'project')?.id ?? null,
    created_at: issue.created_at,
    updated_at: issue.updated_at,
  };
}

async function publishEvent(event: PlatformEvent): Promise<void> {
  try {
    await eventBus.publish(event);
  } catch (err) {
    console.error(`Failed to publish ${event.type} event after issue commit:`, err);
  }
}
