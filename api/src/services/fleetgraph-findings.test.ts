import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    connect: vi.fn(),
  },
}));

vi.mock('../collaboration/index.js', () => ({
  broadcastToUser: vi.fn(),
}));

import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import {
  FleetGraphFindingError,
  updateFleetGraphFinding,
} from './fleetgraph-findings.js';

describe('FleetGraph findings', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const findingId = '00000000-0000-4000-8000-000000000002';
  const userId = '00000000-0000-4000-8000-000000000003';

  beforeEach(() => {
    vi.mocked(pool.connect).mockReset();
    vi.mocked(broadcastToUser).mockReset();
  });

  it('expires pending action proposals when resolving a finding', async () => {
    const resolvedFinding = finding({ status: 'resolved' });
    const client = mockClient([
      { rows: [] },
      { rows: [finding()] },
      { rows: [resolvedFinding] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    const result = await updateFleetGraphFinding({
      workspaceId,
      userId,
      findingId,
      action: 'resolve',
    });

    expect(result).toEqual(resolvedFinding);
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'expired'"),
      [findingId, workspaceId, userId]
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(broadcastToUser).toHaveBeenCalledWith(userId, 'fleetgraph:updated', {
      findingId,
      action: 'resolve',
    });
  });

  it('snoozes findings without expiring pending action proposals', async () => {
    const snoozedFinding = finding({ snoozed_until: new Date('2026-05-29T12:00:00Z') });
    const client = mockClient([
      { rows: [] },
      { rows: [finding()] },
      { rows: [snoozedFinding] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    const result = await updateFleetGraphFinding({
      workspaceId,
      userId,
      findingId,
      action: 'snooze',
    });

    expect(result).toEqual(snoozedFinding);
    expect(client.query).not.toHaveBeenCalledWith(
      expect.stringContaining('fleetgraph_action_proposals'),
      expect.anything()
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('rolls back when the finding is not open or visible to the user', async () => {
    const client = mockClient([
      { rows: [] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(updateFleetGraphFinding({
      workspaceId,
      userId,
      findingId,
      action: 'resolve',
    })).rejects.toMatchObject({
      statusCode: 404,
    } satisfies Partial<FleetGraphFindingError>);

    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  });

  function finding(overrides: Record<string, unknown> = {}) {
    return {
      id: findingId,
      workspace_id: workspaceId,
      target_user_id: userId,
      status: 'open',
      snoozed_until: null,
      created_at: new Date('2026-05-29T12:00:00Z'),
      updated_at: new Date('2026-05-29T12:00:00Z'),
      ...overrides,
    };
  }
});

function mockClient(results: Array<{ rows: unknown[] }>) {
  return {
    query: vi.fn()
      .mockImplementation(() => Promise.resolve(results.shift() ?? { rows: [] })),
    release: vi.fn(),
  };
}
