import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../db/client.js';
import { inProcessEventBus } from '../platform/events/InProcessEventBus.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { PlatformEvent } from '../platform/events/EventRegistry.js';
import type { StableDocumentCursor } from '../platform/pagination/cursor.js';

export class SprintServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'SprintServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const PUBLIC_SPRINT_STATUSES = ['planning', 'active', 'completed'] as const;
export type PublicSprintStatus = typeof PUBLIC_SPRINT_STATUSES[number];

export type PublicSprint = {
  id: string;
  title: string;
  sprint_number: number;
  status: PublicSprintStatus;
  owner_id: string | null;
  program_id: string | null;
  issue_count: number;
  completed_count: number;
  started_count: number;
  planned_issue_ids: string[] | null;
  snapshot_taken_at: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
};

export type ListPublicSprintsInput = {
  workspaceId: string;
  limit: number;
  cursor?: StableDocumentCursor;
  status?: PublicSprintStatus;
};

export type ListPublicSprintsResult = {
  sprints: PublicSprint[];
  nextCursorSource: StableDocumentCursor | null;
};

export type PublicSprintTransitionResult = {
  sprint: PublicSprint;
  snapshot_issue_count?: number;
};

let eventBus: IEventBus = inProcessEventBus;

export class SprintService {
  static setEventBusForTesting(bus: IEventBus): void {
    eventBus = bus;
  }

  static resetEventBusForTesting(): void {
    eventBus = inProcessEventBus;
  }

  static async list(input: ListPublicSprintsInput): Promise<ListPublicSprintsResult> {
    const params: unknown[] = [input.workspaceId];
    let query = publicSprintSelectSql(`
      WHERE d.workspace_id = $1
        AND d.document_type = 'sprint'
        AND d.visibility = 'workspace'
        AND d.archived_at IS NULL
        AND d.deleted_at IS NULL
    `);

    if (input.status) {
      params.push(input.status);
      query += ` AND COALESCE(d.properties->>'status', 'planning') = $${params.length}`;
    }

    if (input.cursor) {
      params.push(input.cursor.timestamp, input.cursor.id);
      query += ` AND (d.created_at, d.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`;
    }

    params.push(input.limit + 1);
    query += ` ORDER BY d.created_at DESC, d.id DESC LIMIT $${params.length}`;

    const result = await pool.query(query, params);
    const rows = result.rows.slice(0, input.limit);
    const extra = result.rows[input.limit];

    return {
      sprints: rows.map(toPublicSprint),
      nextCursorSource: extra ? toCursor(rows.at(-1) ?? extra) : null,
    };
  }

  static async get(input: { workspaceId: string; sprintId: string }): Promise<PublicSprint | null> {
    const result = await pool.query(
      publicSprintSelectSql(`
        WHERE d.id = $1
          AND d.workspace_id = $2
          AND d.document_type = 'sprint'
          AND d.visibility = 'workspace'
          AND d.archived_at IS NULL
          AND d.deleted_at IS NULL
      `),
      [input.sprintId, input.workspaceId]
    );

    return result.rows[0] ? toPublicSprint(result.rows[0]) : null;
  }

  static async getCommitted(input: { workspaceId: string; sprintId: string }): Promise<PublicSprint | null> {
    const result = await pool.query(
      publicSprintSelectSql(`
        WHERE d.id = $1
          AND d.workspace_id = $2
          AND d.document_type = 'sprint'
          AND d.archived_at IS NULL
          AND d.deleted_at IS NULL
      `),
      [input.sprintId, input.workspaceId]
    );

    return result.rows[0] ? toPublicSprint(result.rows[0]) : null;
  }

  static async start(input: { workspaceId: string; sprintId: string; actorUserId?: string | null }): Promise<PublicSprintTransitionResult> {
    return transitionSprint(input, 'active');
  }

  static async complete(input: { workspaceId: string; sprintId: string; actorUserId?: string | null }): Promise<PublicSprintTransitionResult> {
    return transitionSprint(input, 'completed');
  }

  static async publishCommittedTransition(input: {
    workspaceId: string;
    sprint: PublicSprint;
    nextStatus: 'active' | 'completed';
    actorUserId?: string | null;
  }): Promise<void> {
    await publishEvent(buildSprintTransitionEvent(input, input.sprint, input.nextStatus));
  }
}

async function transitionSprint(
  input: { workspaceId: string; sprintId: string; actorUserId?: string | null },
  nextStatus: 'active' | 'completed'
): Promise<PublicSprintTransitionResult> {
  const client = await pool.connect();
  try {
    await client.query<never>('BEGIN');

    const existing = await client.query(
      `SELECT *
       FROM documents
       WHERE id = $1
         AND workspace_id = $2
         AND document_type = 'sprint'
         AND visibility = 'workspace'
         AND archived_at IS NULL
         AND deleted_at IS NULL
       FOR UPDATE`,
      [input.sprintId, input.workspaceId]
    );

    if (existing.rows.length === 0) {
      throw new SprintServiceError(404, 'SPRINT_NOT_FOUND', 'Sprint was not found');
    }

    const current = existing.rows[0];
    const currentProps = current.properties || {};
    const currentStatus = currentProps.status || 'planning';
    if (nextStatus === 'active' && currentStatus !== 'planning') {
      throw new SprintServiceError(400, 'INVALID_SPRINT_TRANSITION', `Cannot start sprint from ${currentStatus}`);
    }
    if (nextStatus === 'completed' && currentStatus !== 'active') {
      throw new SprintServiceError(400, 'INVALID_SPRINT_TRANSITION', `Cannot complete sprint from ${currentStatus}`);
    }

    const plannedIssueIds = nextStatus === 'active'
      ? await takeSprintSnapshot(client, input.workspaceId, input.sprintId)
      : null;
    const now = new Date().toISOString();
    const nextProps = {
      ...currentProps,
      status: nextStatus,
      ...(plannedIssueIds ? { planned_issue_ids: plannedIssueIds, snapshot_taken_at: now } : {}),
      ...(nextStatus === 'completed' ? { completed_at: now } : {}),
    };

    await client.query<never>(
      `UPDATE documents
       SET properties = $1,
           updated_at = now(),
           ${nextStatus === 'active' ? 'started_at = COALESCE(started_at, now())' : 'completed_at = COALESCE(completed_at, now())'}
       WHERE id = $2 AND workspace_id = $3`,
      [JSON.stringify(nextProps), input.sprintId, input.workspaceId]
    );

    const updated = await client.query(
      publicSprintSelectSql(`
        WHERE d.id = $1
          AND d.workspace_id = $2
          AND d.document_type = 'sprint'
      `),
      [input.sprintId, input.workspaceId]
    );

    await client.query<never>('COMMIT');
    const transitionResult = {
      sprint: toPublicSprint(updated.rows[0]),
      ...(plannedIssueIds ? { snapshot_issue_count: plannedIssueIds.length } : {}),
    };
    await publishEvent(buildSprintTransitionEvent(input, transitionResult.sprint, nextStatus));
    return transitionResult;
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function takeSprintSnapshot(client: PoolClient, workspaceId: string, sprintId: string): Promise<string[]> {
  const result = await client.query(
    `SELECT d.id
     FROM documents d
     JOIN document_associations da
       ON da.document_id = d.id
      AND da.related_id = $1
      AND da.relationship_type = 'sprint'
     WHERE d.workspace_id = $2
       AND d.document_type = 'issue'
       AND d.visibility = 'workspace'
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     ORDER BY d.updated_at DESC, d.id DESC`,
    [sprintId, workspaceId]
  );

  return result.rows.map((row) => row.id);
}

function publicSprintSelectSql(whereClause: string): string {
  return `
    SELECT d.id, d.title, d.properties, d.created_at, d.updated_at, d.started_at, d.completed_at,
           to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor,
           prog.related_id AS program_id,
           (SELECT COUNT(*)
            FROM documents i
            JOIN document_associations ida
              ON ida.document_id = i.id
             AND ida.related_id = d.id
             AND ida.relationship_type = 'sprint'
            WHERE i.workspace_id = d.workspace_id
              AND i.document_type = 'issue'
              AND i.visibility = 'workspace'
              AND i.archived_at IS NULL
              AND i.deleted_at IS NULL) AS issue_count,
           (SELECT COUNT(*)
            FROM documents i
            JOIN document_associations ida
              ON ida.document_id = i.id
             AND ida.related_id = d.id
             AND ida.relationship_type = 'sprint'
            WHERE i.workspace_id = d.workspace_id
              AND i.document_type = 'issue'
              AND i.visibility = 'workspace'
              AND i.properties->>'state' = 'done'
              AND i.archived_at IS NULL
              AND i.deleted_at IS NULL) AS completed_count,
           (SELECT COUNT(*)
            FROM documents i
            JOIN document_associations ida
              ON ida.document_id = i.id
             AND ida.related_id = d.id
             AND ida.relationship_type = 'sprint'
            WHERE i.workspace_id = d.workspace_id
              AND i.document_type = 'issue'
              AND i.visibility = 'workspace'
              AND i.properties->>'state' IN ('in_progress', 'in_review')
              AND i.archived_at IS NULL
              AND i.deleted_at IS NULL) AS started_count
    FROM documents d
    LEFT JOIN document_associations prog
      ON prog.document_id = d.id
     AND prog.relationship_type = 'program'
    ${whereClause}
  `;
}

function toPublicSprint(row: any): PublicSprint {
  const props = row.properties || {};
  return {
    id: row.id,
    title: row.title,
    sprint_number: Number(props.sprint_number || 1),
    status: props.status || 'planning',
    owner_id: typeof props.owner_id === 'string' ? props.owner_id : null,
    program_id: row.program_id ?? null,
    issue_count: Number(row.issue_count || 0),
    completed_count: Number(row.completed_count || 0),
    started_count: Number(row.started_count || 0),
    planned_issue_ids: Array.isArray(props.planned_issue_ids) ? props.planned_issue_ids : null,
    snapshot_taken_at: typeof props.snapshot_taken_at === 'string' ? props.snapshot_taken_at : null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    started_at: row.started_at ? toIso(row.started_at) : null,
    completed_at: row.completed_at ? toIso(row.completed_at) : null,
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

function buildSprintTransitionEvent(
  input: { workspaceId: string; actorUserId?: string | null },
  sprint: PublicSprint,
  nextStatus: 'active' | 'completed'
): PlatformEvent {
  const occurredAt = nextStatus === 'active'
    ? sprint.started_at ?? sprint.updated_at
    : sprint.completed_at ?? sprint.updated_at;

  if (nextStatus === 'active') {
    return {
      id: uuidv4(),
      type: 'sprint.started',
      schema_version: 1,
      occurred_at: occurredAt,
      data: {
        sprint: toSprintReference(input.workspaceId, sprint),
        started_by: input.actorUserId ?? null,
        started_at: occurredAt,
      },
    };
  }

  return {
    id: uuidv4(),
    type: 'sprint.completed',
    schema_version: 1,
    occurred_at: occurredAt,
    data: {
      sprint: toSprintReference(input.workspaceId, sprint),
      completed_by: input.actorUserId ?? null,
      completed_at: occurredAt,
    },
  };
}

function toSprintReference(workspaceId: string, sprint: PublicSprint) {
  const status: 'planned' | 'active' | 'completed' = sprint.status === 'planning' ? 'planned' : sprint.status;
  return {
    id: sprint.id,
    workspace_id: workspaceId,
    title: sprint.title,
    sprint_number: sprint.sprint_number,
    status,
    project_id: sprint.program_id,
    start_date: null,
    end_date: null,
    created_at: sprint.created_at,
    updated_at: sprint.updated_at,
  };
}

async function publishEvent(event: PlatformEvent): Promise<void> {
  try {
    await eventBus.publish(event);
  } catch (err) {
    console.error(`Failed to publish ${event.type} event after sprint commit:`, err);
  }
}
