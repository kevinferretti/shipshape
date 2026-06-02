import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    connect: vi.fn(),
    query: vi.fn(),
  },
}));

import { pool } from '../db/client.js';
import { SprintService } from './sprints.js';
import type { IEventBus } from '../platform/events/IEventBus.js';
import type { PlatformEvent } from '../platform/events/EventRegistry.js';

describe('SprintService events', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const actorUserId = '00000000-0000-4000-8000-000000000002';
  const sprintId = '00000000-0000-4000-8000-000000000003';

  beforeEach(() => {
    vi.mocked(pool.connect).mockReset();
    vi.mocked(pool.query).mockReset();
    SprintService.resetEventBusForTesting();
  });

  it('loads committed sprints for internal event publishing without public visibility filtering', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [sprintRow({ properties: { sprint_number: 3, status: 'active' } })],
    } as never);

    const sprint = await SprintService.getCommitted({ workspaceId, sprintId });

    expect(sprint).toEqual(expect.objectContaining({
      id: sprintId,
      status: 'active',
    }));
    const firstQuery = vi.mocked(pool.query).mock.calls[0];
    expect(firstQuery).toBeDefined();
    const queryText = firstQuery![0] as string;
    expect(queryText).not.toContain('AND d.visibility =');
  });

  it('publishes sprint.started after start commits', async () => {
    const eventBus = new CapturingEventBus();
    SprintService.setEventBusForTesting(eventBus);
    const client = mockClient([
      { rows: [] },
      { rows: [sprintRow({ properties: { sprint_number: 3, status: 'planning' } })] },
      { rows: [{ id: '00000000-0000-4000-8000-000000000004' }] },
      { rows: [] },
      { rows: [sprintRow({ properties: { sprint_number: 3, status: 'active' }, started_at: '2026-01-02T00:00:00.000Z' })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    const result = await SprintService.start({ workspaceId, sprintId, actorUserId });

    expect(result.snapshot_issue_count).toBe(1);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'sprint.started',
      data: expect.objectContaining({
        sprint: expect.objectContaining({
          id: sprintId,
          workspace_id: workspaceId,
          status: 'active',
        }),
        started_by: actorUserId,
      }),
    }));
  });

  it('publishes sprint.completed after complete commits and not on invalid transition', async () => {
    const eventBus = new CapturingEventBus();
    SprintService.setEventBusForTesting(eventBus);
    const successClient = mockClient([
      { rows: [] },
      { rows: [sprintRow({ properties: { sprint_number: 3, status: 'active' }, started_at: '2026-01-02T00:00:00.000Z' })] },
      { rows: [] },
      { rows: [sprintRow({ properties: { sprint_number: 3, status: 'completed' }, started_at: '2026-01-02T00:00:00.000Z', completed_at: '2026-01-03T00:00:00.000Z' })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValueOnce(successClient as never);

    await SprintService.complete({ workspaceId, sprintId, actorUserId });

    expect(successClient.query).toHaveBeenCalledWith('COMMIT');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'sprint.completed',
      data: expect.objectContaining({
        sprint: expect.objectContaining({
          id: sprintId,
          workspace_id: workspaceId,
          status: 'completed',
        }),
        completed_by: actorUserId,
      }),
    }));

    const failureClient = mockClient([
      { rows: [] },
      { rows: [sprintRow({ properties: { sprint_number: 4, status: 'planning' } })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValueOnce(failureClient as never);

    await expect(SprintService.complete({ workspaceId, sprintId, actorUserId }))
      .rejects.toThrow('Cannot complete sprint from planning');

    expect(failureClient.query).toHaveBeenCalledWith('ROLLBACK');
    expect(eventBus.published).toHaveLength(1);
  });
});

function sprintRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000003',
    title: 'Week 3',
    properties: { sprint_number: 3, status: 'planning' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    started_at: null,
    completed_at: null,
    program_id: null,
    issue_count: 1,
    completed_count: 0,
    started_count: 0,
    ...overrides,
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
