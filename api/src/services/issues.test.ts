import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    connect: vi.fn(),
    query: vi.fn(),
  },
}));

vi.mock('../utils/document-crud.js', () => ({
  getBelongsToAssociations: vi.fn(),
  getBelongsToAssociationsBatch: vi.fn(),
  getTimestampUpdates: vi.fn(() => ({})),
  logDocumentChange: vi.fn(),
}));

import { pool } from '../db/client.js';
import { getBelongsToAssociations } from '../utils/document-crud.js';
import { PublicIssueService, assignIssueAssignee } from './issues.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { PlatformEvent } from '../platform/events/EventRegistry.js';

describe('PublicIssueService events', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const actorUserId = '00000000-0000-4000-8000-000000000002';
  const assigneeId = '00000000-0000-4000-8000-000000000003';
  const issueId = '00000000-0000-4000-8000-000000000004';

  beforeEach(() => {
    vi.mocked(pool.connect).mockReset();
    vi.mocked(pool.query).mockReset();
    vi.mocked(getBelongsToAssociations).mockReset();
    vi.mocked(getBelongsToAssociations).mockResolvedValue([]);
    PublicIssueService.resetEventBusForTesting();
  });

  it('publishes issue.created after create commits', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);
    const row = issueRow({ title: 'Created issue' });
    const client = mockClient([
      { rows: [] },
      { rows: [] },
      { rows: [{ next_number: 7 }] },
      { rows: [row] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await PublicIssueService.create({
      workspaceId,
      actorUserId,
      title: 'Created issue',
      state: 'backlog',
      priority: 'medium',
    });

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'issue.created',
      data: {
        issue: expect.objectContaining({
          id: issueId,
          workspace_id: workspaceId,
          title: 'Created issue',
          state: 'backlog',
          priority: 'medium',
        }),
      },
    }));
  });

  it('publishes issue.status_changed after status update commits', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [issueRow({ state: 'backlog' })] },
      { rows: [] },
      { rows: [] },
      { rows: [issueRow({ state: 'done' })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await PublicIssueService.updateStatus({
      workspaceId,
      issueId,
      actorUserId,
      state: 'done',
    });

    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'issue.status_changed',
      data: expect.objectContaining({
        previous_status: 'backlog',
        status: 'done',
        changed_by: actorUserId,
      }),
    }));
  });

  it('publishes issue.assigned after assignment commits and not when assignment fails', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);
    const successClient = mockClient([
      { rows: [] },
      { rows: [{ id: 'membership-id' }] },
      { rows: [{ id: issueId, title: 'Assigned issue', properties: {}, ticket_number: 11 }] },
      { rows: [{ id: issueId, workspace_id: workspaceId, title: 'Assigned issue', ticket_number: 11, assignee_id: assigneeId, updated_at: '2026-01-02T00:00:00.000Z' }] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValueOnce(successClient as never);

    await assignIssueAssignee({
      workspaceId,
      issueId,
      assigneeId,
      actorUserId,
    });

    expect(successClient.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'issue.assigned',
      data: expect.objectContaining({
        previous_assignee_id: null,
        assignee_id: assigneeId,
        assigned_by: actorUserId,
      }),
    }));

    const failureClient = mockClient([
      { rows: [] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValueOnce(failureClient as never);

    await expect(assignIssueAssignee({
      workspaceId,
      issueId,
      assigneeId,
      actorUserId,
    })).rejects.toThrow('Assignee is not a member of this workspace');

    expect(failureClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(eventBus.published).toHaveLength(1);
  });
});

function issueRow(overrides: Record<string, unknown> = {}) {
  const overrideProperties = overrides.properties as Record<string, unknown> | undefined;
  const { properties: _properties, state, ...rest } = overrides;
  return {
    id: '00000000-0000-4000-8000-000000000004',
    title: 'Issue',
    content: null,
    ticket_number: 7,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    cancelled_at: null,
    reopened_at: null,
    ...rest,
    properties: {
      state: 'backlog',
      priority: 'medium',
      source: 'external',
      ...overrideProperties,
      ...(typeof state === 'string' ? { state } : {}),
    },
  };
}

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
