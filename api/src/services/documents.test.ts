import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
}));

vi.mock('../middleware/visibility.js', () => ({
  isWorkspaceAdmin: vi.fn(),
}));

import { pool } from '../db/client.js';
import { isWorkspaceAdmin } from '../middleware/visibility.js';
import { DocumentService } from './documents.js';
import { documentPluginRuntime } from '../platform/plugins/InProcessPluginRuntime.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { PlatformEvent } from '../platform/events/EventRegistry.js';

describe('DocumentService', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const userId = '00000000-0000-4000-8000-000000000002';
  const parentId = '00000000-0000-4000-8000-000000000003';
  const documentId = '00000000-0000-4000-8000-000000000004';

  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
    vi.mocked(pool.connect).mockReset();
    vi.mocked(isWorkspaceAdmin).mockReset();
    documentPluginRuntime.clearDocumentBeforeCreatePlugins();
    DocumentService.resetEventBusForTesting();
  });

  it('lists only documents visible in the workspace scope and flattens compatibility fields', async () => {
    vi.mocked(isWorkspaceAdmin).mockResolvedValue(false);
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{
        id: documentId,
        properties: {
          state: 'backlog',
          priority: 'high',
          estimate: 3,
          assignee_id: userId,
          source: 'internal',
          prefix: 'ABC',
          color: '#123456',
        },
      }],
    } as never);

    const documents = await DocumentService.listVisibleDocuments({
      userId,
      workspaceId,
      type: 'wiki',
      parentId: null,
      parentIdProvided: true,
    });

    expect(documents).toEqual([
      expect.objectContaining({
        id: documentId,
        state: 'backlog',
        priority: 'high',
        estimate: 3,
        assignee_id: userId,
        source: 'internal',
        prefix: 'ABC',
        color: '#123456',
      }),
    ]);
    expect(isWorkspaceAdmin).toHaveBeenCalledWith(userId, workspaceId);
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining("AND (visibility = 'workspace' OR created_by = $2 OR $3 = TRUE)"),
      [workspaceId, userId, false, 'wiki']
    );
    expect(String(vi.mocked(pool.query).mock.calls[0]?.[0])).toContain('AND parent_id IS NULL');
  });

  it('returns a document only when the centralized visibility check allows access', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{
        id: documentId,
        title: 'Private doc',
        can_access: false,
      }],
    } as never);

    await expect(DocumentService.getVisibleDocument({ id: documentId, userId, workspaceId }))
      .resolves.toBeNull();

    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining("(d.visibility = 'workspace' OR d.created_by = $2 OR"),
      [documentId, userId, workspaceId]
    );
  });

  it('lists public wiki documents with stable cursor ordering and workspace visibility only', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [
        {
          id: documentId,
          created_at: new Date('2026-01-02T00:00:00.123Z'),
          created_at_cursor: '2026-01-02T00:00:00.123456Z',
        },
        {
          id: parentId,
          created_at: new Date('2026-01-01T00:00:00.000Z'),
          created_at_cursor: '2026-01-01T00:00:00.000000Z',
        },
      ],
    } as never);

    const page = await DocumentService.listPublicWikiDocuments({
      workspaceId,
      limit: 1,
      cursor: {
        id: '00000000-0000-4000-8000-000000000005',
        timestamp: '2026-01-03T00:00:00.000Z',
      },
    });

    expect(page.documents).toEqual([{
      id: documentId,
      created_at: new Date('2026-01-02T00:00:00.123Z'),
      created_at_cursor: '2026-01-02T00:00:00.123456Z',
    }]);
    expect(page.nextCursorSource).toEqual({
      id: documentId,
      timestamp: '2026-01-02T00:00:00.123456Z',
    });
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining('created_at_cursor'),
      [
        workspaceId,
        '2026-01-03T00:00:00.000Z',
        '00000000-0000-4000-8000-000000000005',
        2,
      ]
    );
    expect(String(vi.mocked(pool.query).mock.calls[0]?.[0])).toContain("AND visibility = 'workspace'");
    expect(String(vi.mocked(pool.query).mock.calls[0]?.[0])).toContain('ORDER BY created_at DESC, id DESC');
    expect(String(vi.mocked(pool.query).mock.calls[0]?.[0])).toContain('(created_at, id) < ($2::timestamptz, $3::uuid)');
  });

  it('creates wiki documents in one transaction with inherited visibility and associations', async () => {
    const newDoc = {
      id: documentId,
      workspace_id: workspaceId,
      document_type: 'wiki',
      title: 'Child wiki',
      visibility: 'private',
      created_by: userId,
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      updated_at: new Date('2026-01-01T00:00:00.000Z'),
    };
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [{ visibility: 'private' }] },
      { rows: [newDoc] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    const result = await DocumentService.createWikiDocument({
      userId,
      workspaceId,
      title: 'Child wiki',
      parentId,
      sprintId: '00000000-0000-4000-8000-000000000005',
      belongsTo: [{ id: parentId, type: 'parent' }],
    });

    expect(result).toEqual(newDoc);
    expect(client.query).toHaveBeenCalledWith('BEGIN');
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO documents'),
      [
        workspaceId,
        'wiki',
        'Child wiki',
        parentId,
        JSON.stringify({}),
        userId,
        'private',
        null,
      ]
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalled();
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'document.created',
      schema_version: 1,
      data: {
        document: {
          id: documentId,
          workspace_id: workspaceId,
          document_type: 'wiki',
          title: 'Child wiki',
          visibility: 'private',
          created_by: userId,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
      },
    }));
  });

  it('publishes the same document.created shape for generic document creation', async () => {
    const newDoc = {
      id: documentId,
      workspace_id: workspaceId,
      document_type: 'issue',
      title: 'Created issue',
      visibility: 'workspace',
      created_by: userId,
      created_at: '2026-01-02T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
    };
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [newDoc] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await DocumentService.createDocument({
      userId,
      workspaceId,
      title: 'Created issue',
      documentType: 'issue',
      properties: { state: 'backlog' },
    });

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'document.created',
      schema_version: 1,
      data: {
        document: {
          id: documentId,
          workspace_id: workspaceId,
          document_type: 'issue',
          title: 'Created issue',
          visibility: 'workspace',
          created_by: userId,
          created_at: '2026-01-02T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
        },
      },
    }));
  });

  it('runs document.beforeCreate plugins before inserting documents', async () => {
    const newDoc = {
      id: documentId,
      workspace_id: workspaceId,
      document_type: 'wiki',
      title: 'Tagged wiki',
      visibility: 'workspace',
      properties: { plugin_checked: true },
      created_by: userId,
      created_at: '2026-01-02T00:00:00.000Z',
      updated_at: '2026-01-02T00:00:00.000Z',
    };
    const client = mockClient([
      { rows: [] },
      { rows: [newDoc] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);
    documentPluginRuntime.registerDocumentBeforeCreatePlugin({
      id: 'tag-before-create',
      source: `
        return {
          title: context.document.title.replace('Draft', 'Tagged'),
          properties: {
            ...context.document.properties,
            plugin_checked: true,
          },
        };
      `,
    });

    await expect(DocumentService.createWikiDocument({
      userId,
      workspaceId,
      title: 'Draft wiki',
      properties: { source: 'test' },
    })).resolves.toEqual(newDoc);

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO documents'),
      [
        workspaceId,
        'wiki',
        'Tagged wiki',
        null,
        JSON.stringify({ source: 'test', plugin_checked: true }),
        userId,
        'workspace',
        null,
      ]
    );
  });

  it('returns the committed document when post-commit event publishing fails', async () => {
    const newDoc = {
      id: documentId,
      workspace_id: workspaceId,
      document_type: 'wiki',
      title: 'Created wiki',
      visibility: 'workspace',
      created_by: userId,
      created_at: '2026-01-03T00:00:00.000Z',
      updated_at: '2026-01-03T00:00:00.000Z',
    };
    const eventBus = new ThrowingEventBus();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    DocumentService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [newDoc] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(DocumentService.createWikiDocument({
      userId,
      workspaceId,
      title: 'Created wiki',
    })).resolves.toEqual(newDoc);

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.query).not.toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalled();
    expect(eventBus.published).toHaveLength(1);
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to publish document.created event after document commit:',
      expect.any(Error)
    );
    consoleError.mockRestore();
  });

  it('does not publish document.created when the write rolls back', async () => {
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(new Error('insert failed'))
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(DocumentService.createWikiDocument({
      userId,
      workspaceId,
      title: 'Failed wiki',
    })).rejects.toThrow('insert failed');

    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(eventBus.published).toEqual([]);
  });

  it('publishes document.updated after update commits', async () => {
    const updatedDoc = {
      id: documentId,
      workspace_id: workspaceId,
      document_type: 'wiki',
      title: 'Updated wiki',
      visibility: 'workspace',
      created_by: userId,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-04T00:00:00.000Z',
    };
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [{ id: documentId }] },
      { rows: [updatedDoc] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(DocumentService.updateDocument({
      id: documentId,
      userId,
      workspaceId,
      title: 'Updated wiki',
    })).resolves.toEqual(updatedDoc);

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'document.updated',
      schema_version: 1,
      data: {
        document: {
          id: documentId,
          workspace_id: workspaceId,
          document_type: 'wiki',
          title: 'Updated wiki',
          visibility: 'workspace',
          created_by: userId,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-04T00:00:00.000Z',
        },
        changed_fields: ['title'],
        updated_by: userId,
      },
    }));
  });

  it('publishes document.deleted after delete commits', async () => {
    const deletedAt = '2026-01-05T00:00:00.000Z';
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [{ id: documentId, workspace_id: workspaceId, document_type: 'wiki', title: 'Deleted wiki' }] },
      { rows: [{ id: documentId, workspace_id: workspaceId, document_type: 'wiki', title: 'Deleted wiki', deleted_at: deletedAt }] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(DocumentService.deleteDocument({
      id: documentId,
      userId,
      workspaceId,
    })).resolves.toBe(true);

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'document.deleted',
      schema_version: 1,
      data: {
        document: {
          id: documentId,
          workspace_id: workspaceId,
          document_type: 'wiki',
          title: 'Deleted wiki',
        },
        deleted_by: userId,
        deleted_at: deletedAt,
      },
    }));
  });

  it('does not publish document.updated when update rolls back', async () => {
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: documentId }] })
        .mockRejectedValueOnce(new Error('update failed'))
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(DocumentService.updateDocument({
      id: documentId,
      userId,
      workspaceId,
      title: 'Failed update',
    })).rejects.toThrow('update failed');

    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(eventBus.published).toEqual([]);
  });
});

function mockClient(results: Array<{ rows: unknown[] }>) {
  return {
    query: vi.fn().mockImplementation(() => Promise.resolve(results.shift() ?? { rows: [] })),
    release: vi.fn(),
  };
}

class CapturingEventBus implements IEventBus {
  published: PlatformEvent[] = [];

  async publish<TEvent extends PlatformEvent>(event: TEvent): Promise<void> {
    this.published.push(event);
  }

  subscribe() {
    return { unsubscribe: vi.fn() };
  }

  subscribeAll() {
    return { unsubscribe: vi.fn() };
  }
}

class ThrowingEventBus extends CapturingEventBus {
  async publish<TEvent extends PlatformEvent>(event: TEvent): Promise<void> {
    await super.publish(event);
    throw new Error('subscriber failed');
  }
}
