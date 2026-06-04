import type { PoolClient } from 'pg';
import { v4 as uuidv4 } from 'uuid';
import { pool } from '../db/client.js';
import { isWorkspaceAdmin } from '../middleware/visibility.js';
import { inProcessEventBus } from '../platform/events/InProcessEventBus.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { DocumentCreatedEvent, PlatformEvent } from '../platform/events/EventRegistry.js';
import { documentPluginRuntime } from '../platform/plugins/InProcessPluginRuntime.js';

export type DocumentVisibility = 'private' | 'workspace';

export type DocumentType =
  | 'wiki'
  | 'issue'
  | 'program'
  | 'project'
  | 'sprint'
  | 'person'
  | 'weekly_plan'
  | 'weekly_retro';

export type DocumentAssociationInput = {
  id: string;
  type: 'program' | 'project' | 'sprint' | 'parent';
};

export type CreateDocumentInput = {
  userId: string;
  workspaceId: string;
  title: string;
  documentType: DocumentType;
  parentId?: string | null;
  programId?: string | null;
  sprintId?: string | null;
  properties?: Record<string, unknown>;
  visibility?: DocumentVisibility;
  content?: unknown;
  belongsTo?: DocumentAssociationInput[];
};

export type ListVisibleDocumentsInput = {
  userId: string;
  workspaceId: string;
  type?: string;
  parentId?: string | null;
  parentIdProvided?: boolean;
};

export type UpdateDocumentInput = {
  id: string;
  userId: string;
  workspaceId: string;
  title?: string;
  content?: unknown;
  properties?: Record<string, unknown>;
  visibility?: DocumentVisibility;
};

export type DeleteDocumentInput = {
  id: string;
  userId: string;
  workspaceId: string;
};

export type CommittedDocumentUpdateInput = {
  document: any;
  changedFields: string[];
  updatedBy: string | null;
};

export type CommittedDocumentDeleteInput = {
  document: any;
  deletedBy: string | null;
};

export type GetVisibleDocumentInput = {
  id: string;
  userId: string;
  workspaceId: string;
  includeArchived?: boolean;
};

export type ListPublicWikiDocumentsInput = {
  workspaceId: string;
  limit: number;
  cursor?: {
    id: string;
    timestamp: string;
  };
};

export type PublicWikiDocumentPage = {
  documents: any[];
  nextCursorSource: {
    id: string;
    timestamp: string;
  } | null;
};

export type DocumentAccessResult = {
  canAccess: boolean;
  doc: any | null;
};

let eventBus: IEventBus = inProcessEventBus;

export class DocumentService {
  static setEventBusForTesting(bus: IEventBus): void {
    eventBus = bus;
  }

  static resetEventBusForTesting(): void {
    eventBus = inProcessEventBus;
  }

  static async publishCommittedUpdate(input: CommittedDocumentUpdateInput): Promise<void> {
    if (input.changedFields.length === 0) {
      return;
    }
    await publishEvent(buildDocumentUpdatedEvent(input.document, input.changedFields, input.updatedBy));
  }

  static async publishCommittedDelete(input: CommittedDocumentDeleteInput): Promise<void> {
    await publishEvent(buildDocumentDeletedEvent(input.document, input.deletedBy));
  }

  static async createWikiDocument(input: Omit<CreateDocumentInput, 'documentType'>): Promise<any> {
    return this.createDocument({
      ...input,
      documentType: 'wiki',
    });
  }

  static async createDocument(input: CreateDocumentInput): Promise<any> {
    const createInput = await documentPluginRuntime.runDocumentBeforeCreate(input);
    const client = await pool.connect();
    let committed = false;
    let document: any;

    try {
      await client.query<never>('BEGIN');
      document = await this.createDocumentWithClient(client, createInput);
      await client.query<never>('COMMIT');
      committed = true;
    } catch (err) {
      if (!committed) {
        await client.query<never>('ROLLBACK');
      }
      throw err;
    } finally {
      client.release();
    }

    await publishDocumentCreatedEvent(document);
    return document;
  }

  static async listVisibleDocuments(input: ListVisibleDocumentsInput): Promise<any[]> {
    const isAdmin = await isWorkspaceAdmin(input.userId, input.workspaceId);

    let query = `
      SELECT id, workspace_id, document_type, title, parent_id, position,
             ticket_number, properties,
             created_at, updated_at, created_by, visibility
      FROM documents
      WHERE workspace_id = $1
        AND archived_at IS NULL
        AND deleted_at IS NULL
        AND (visibility = 'workspace' OR created_by = $2 OR $3 = TRUE)
    `;
    const params: (string | boolean | null)[] = [input.workspaceId, input.userId, isAdmin];

    if (input.type) {
      query += ` AND document_type = $${params.length + 1}`;
      params.push(input.type);
    }

    if (input.parentIdProvided) {
      if (input.parentId === null) {
        query += ` AND parent_id IS NULL`;
      } else {
        query += ` AND parent_id = $${params.length + 1}`;
        params.push(input.parentId ?? null);
      }
    }

    query += ` ORDER BY position ASC, created_at DESC`;

    const result = await pool.query(query, params);
    return result.rows.map(flattenListDocumentProperties);
  }

  static async updateDocument(input: UpdateDocumentInput): Promise<any> {
    const updates: string[] = [];
    const values: unknown[] = [];
    const changedFields: string[] = [];
    let paramIndex = 1;

    if (input.title !== undefined) {
      updates.push(`title = $${paramIndex++}`);
      values.push(input.title);
      changedFields.push('title');
    }
    if (input.content !== undefined) {
      updates.push(`content = $${paramIndex++}::jsonb`);
      values.push(JSON.stringify(input.content));
      changedFields.push('content');
    }
    if (input.properties !== undefined) {
      updates.push(`properties = $${paramIndex++}`);
      values.push(JSON.stringify(input.properties));
      changedFields.push('properties');
    }
    if (input.visibility !== undefined) {
      updates.push(`visibility = $${paramIndex++}`);
      values.push(input.visibility);
      changedFields.push('visibility');
    }

    if (updates.length === 0) {
      throw new Error('No fields to update');
    }

    const client = await pool.connect();
    let committed = false;
    let document: any;
    try {
      await client.query<never>('BEGIN');
      const access = await client.query(
        `SELECT id
         FROM documents
         WHERE id = $1
           AND workspace_id = $2
           AND deleted_at IS NULL
           AND (visibility = 'workspace' OR created_by = $3 OR
             (SELECT role FROM workspace_memberships WHERE workspace_id = $2 AND user_id = $3) = 'admin')
         FOR UPDATE`,
        [input.id, input.workspaceId, input.userId]
      );

      if (access.rows.length === 0) {
        throw new Error('Document not found');
      }

      updates.push('updated_at = now()');
      const result = await client.query(
        `UPDATE documents
         SET ${updates.join(', ')}
         WHERE id = $${paramIndex} AND workspace_id = $${paramIndex + 1}
         RETURNING *`,
        [...values, input.id, input.workspaceId]
      );
      document = result.rows[0];
      await client.query<never>('COMMIT');
      committed = true;
    } catch (err) {
      if (!committed) {
        await client.query<never>('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }

    await this.publishCommittedUpdate({ document, changedFields, updatedBy: input.userId });
    return document;
  }

  static async deleteDocument(input: DeleteDocumentInput): Promise<boolean> {
    const client = await pool.connect();
    let committed = false;
    let deletedDocument: any | null = null;
    try {
      await client.query<never>('BEGIN');
      const access = await client.query(
        `SELECT id, workspace_id, document_type, title
         FROM documents
         WHERE id = $1
           AND workspace_id = $2
           AND deleted_at IS NULL
           AND (visibility = 'workspace' OR created_by = $3 OR
             (SELECT role FROM workspace_memberships WHERE workspace_id = $2 AND user_id = $3) = 'admin')
         FOR UPDATE`,
        [input.id, input.workspaceId, input.userId]
      );

      if (access.rows.length === 0) {
        throw new Error('Document not found');
      }

      const result = await client.query(
        `UPDATE documents
         SET deleted_at = now(), updated_at = now()
         WHERE id = $1 AND workspace_id = $2
         RETURNING id, workspace_id, document_type, title, deleted_at`,
        [input.id, input.workspaceId]
      );
      deletedDocument = result.rows[0];
      await client.query<never>('COMMIT');
      committed = true;
    } catch (err) {
      if (!committed) {
        await client.query<never>('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      client.release();
    }

    if (deletedDocument) {
      await this.publishCommittedDelete({ document: deletedDocument, deletedBy: input.userId });
    }
    return true;
  }

  static async getVisibleDocument(input: GetVisibleDocumentInput): Promise<any | null> {
    const { doc, canAccess } = await this.getDocumentAccess(input);
    return canAccess ? doc : null;
  }

  static async listPublicWikiDocuments(input: ListPublicWikiDocumentsInput): Promise<PublicWikiDocumentPage> {
    const params: (string | number)[] = [input.workspaceId];
    let cursorFilter = '';

    if (input.cursor) {
      cursorFilter = `
        AND (created_at, id) < ($2::timestamptz, $3::uuid)
      `;
      params.push(input.cursor.timestamp, input.cursor.id);
    }

    params.push(input.limit + 1);
    const limitParam = `$${params.length}`;

    const result = await pool.query(
      `SELECT id, document_type, title, content, created_at, updated_at,
              to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_cursor
       FROM documents
       WHERE workspace_id = $1
         AND document_type = 'wiki'
         AND visibility = 'workspace'
         AND archived_at IS NULL
         AND deleted_at IS NULL
         ${cursorFilter}
       ORDER BY created_at DESC, id DESC
       LIMIT ${limitParam}`,
      params
    );

    const rows = result.rows;
    const documents = rows.slice(0, input.limit);
    const lastDocument = documents[documents.length - 1];

    return {
      documents,
      nextCursorSource: rows.length > input.limit && lastDocument
        ? {
            id: lastDocument.id,
            timestamp: lastDocument.created_at_cursor,
          }
        : null,
    };
  }

  static async getDocumentAccess(input: GetVisibleDocumentInput): Promise<DocumentAccessResult> {
    const archivedFilter = input.includeArchived ? '' : ' AND d.archived_at IS NULL';
    const result = await pool.query(
      `SELECT d.*,
              (d.visibility = 'workspace' OR d.created_by = $2 OR
               (SELECT role FROM workspace_memberships WHERE workspace_id = $3 AND user_id = $2) = 'admin') as can_access
       FROM documents d
       WHERE d.id = $1 AND d.workspace_id = $3${archivedFilter} AND d.deleted_at IS NULL`,
      [input.id, input.userId, input.workspaceId]
    );

    if (result.rows.length === 0) {
      return { canAccess: false, doc: null };
    }

    return {
      canAccess: Boolean(result.rows[0].can_access),
      doc: result.rows[0],
    };
  }

  private static async createDocumentWithClient(
    client: PoolClient,
    input: CreateDocumentInput
  ): Promise<any> {
    const visibility = await resolveCreateVisibility(client, input);

    const result = await client.query(
      `INSERT INTO documents (workspace_id, document_type, title, parent_id, properties, created_by, visibility, content)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        input.workspaceId,
        input.documentType,
        input.title,
        input.parentId || null,
        JSON.stringify(input.properties || {}),
        input.userId,
        visibility,
        input.content ? JSON.stringify(input.content) : null,
      ]
    );

    const newDoc = result.rows[0];
    await createDocumentAssociations(client, newDoc.id, input);

    return newDoc;
  }
}

function buildDocumentCreatedEvent(document: any): DocumentCreatedEvent {
  const occurredAt = toEventTimestamp(document.created_at ?? new Date());
  return {
    id: uuidv4(),
    type: 'document.created',
    schema_version: 1,
    occurred_at: occurredAt,
    data: {
      document: {
        id: document.id,
        workspace_id: document.workspace_id,
        document_type: document.document_type,
        title: document.title,
        visibility: document.visibility,
        created_by: document.created_by ?? null,
        created_at: toEventTimestamp(document.created_at),
        updated_at: toEventTimestamp(document.updated_at),
      },
    },
  };
}

async function publishDocumentCreatedEvent(document: any): Promise<void> {
  await publishEvent(buildDocumentCreatedEvent(document));
}

function buildDocumentUpdatedEvent(document: any, changedFields: string[], updatedBy: string | null): PlatformEvent {
  const occurredAt = toEventTimestamp(document.updated_at ?? new Date());
  return {
    id: uuidv4(),
    type: 'document.updated',
    schema_version: 1,
    occurred_at: occurredAt,
    data: {
      document: toDocumentReference(document),
      changed_fields: changedFields,
      updated_by: updatedBy,
    },
  };
}

function buildDocumentDeletedEvent(document: any, deletedBy: string | null): PlatformEvent {
  const deletedAt = toEventTimestamp(document.deleted_at ?? new Date());
  return {
    id: uuidv4(),
    type: 'document.deleted',
    schema_version: 1,
    occurred_at: deletedAt,
    data: {
      document: {
        id: document.id,
        workspace_id: document.workspace_id,
        document_type: document.document_type,
        title: document.title,
      },
      deleted_by: deletedBy,
      deleted_at: deletedAt,
    },
  };
}

async function publishEvent(event: PlatformEvent): Promise<void> {
  try {
    await eventBus.publish(event);
  } catch (err) {
    console.error(`Failed to publish ${event.type} event after document commit:`, err);
  }
}

function toDocumentReference(document: any) {
  return {
    id: document.id,
    workspace_id: document.workspace_id,
    document_type: document.document_type,
    title: document.title,
    visibility: document.visibility,
    created_by: document.created_by ?? null,
    created_at: toEventTimestamp(document.created_at),
    updated_at: toEventTimestamp(document.updated_at),
  };
}

function toEventTimestamp(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' || typeof value === 'number') {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function flattenListDocumentProperties(row: any): any {
  const props = row.properties || {};
  return {
    ...row,
    state: props.state,
    priority: props.priority,
    estimate: props.estimate,
    assignee_id: props.assignee_id,
    source: props.source,
    prefix: props.prefix,
    color: props.color,
  };
}

async function resolveCreateVisibility(
  client: PoolClient,
  input: CreateDocumentInput & { workspaceId: string }
): Promise<DocumentVisibility> {
  if (input.parentId && !input.visibility) {
    const parentResult = await client.query(
      'SELECT visibility FROM documents WHERE id = $1 AND workspace_id = $2',
      [input.parentId, input.workspaceId]
    );
    if (parentResult.rows[0]?.visibility) {
      return parentResult.rows[0].visibility;
    }
  }

  return input.visibility || 'workspace';
}

async function createDocumentAssociations(
  client: PoolClient,
  documentId: string,
  input: Pick<CreateDocumentInput, 'belongsTo' | 'sprintId' | 'programId'>
): Promise<void> {
  if (input.belongsTo && input.belongsTo.length > 0) {
    for (const assoc of input.belongsTo) {
      await client.query<never>(
        `INSERT INTO document_associations (document_id, related_id, relationship_type)
         VALUES ($1, $2, $3)
         ON CONFLICT (document_id, related_id, relationship_type) DO NOTHING`,
        [documentId, assoc.id, assoc.type]
      );
    }
  }

  if (input.sprintId) {
    await client.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES ($1, $2, 'sprint')
       ON CONFLICT (document_id, related_id, relationship_type) DO NOTHING`,
      [documentId, input.sprintId]
    );
  }

  if (input.programId) {
    await client.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES ($1, $2, 'program')
       ON CONFLICT (document_id, related_id, relationship_type) DO NOTHING`,
      [documentId, input.programId]
    );
  }
}
