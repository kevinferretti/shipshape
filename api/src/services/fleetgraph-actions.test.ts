import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    connect: vi.fn(),
    query: vi.fn(),
  },
}));

vi.mock('../collaboration/index.js', () => ({
  broadcastToUser: vi.fn(),
}));

vi.mock('../utils/document-crud.js', () => ({
  logDocumentChange: vi.fn(),
}));

import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import { logDocumentChange } from '../utils/document-crud.js';
import {
  approveFleetGraphActionProposal,
  FleetGraphActionError,
  rejectFleetGraphActionProposal,
} from './fleetgraph-actions.js';

describe('FleetGraph action proposals', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const actionId = '00000000-0000-4000-8000-000000000002';
  const runId = '00000000-0000-4000-8000-000000000003';
  const findingId = '00000000-0000-4000-8000-000000000004';
  const issueId = '00000000-0000-4000-8000-000000000005';
  const approverId = '00000000-0000-4000-8000-000000000006';
  const assigneeId = '00000000-0000-4000-8000-000000000007';

  beforeEach(() => {
    vi.mocked(pool.connect).mockReset();
    vi.mocked(pool.query).mockReset();
    vi.mocked(broadcastToUser).mockReset();
    vi.mocked(logDocumentChange).mockReset();
  });

  it('executes assign_issue only after approval and records history', async () => {
    const client = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [{ id: 'membership' }] },
      { rows: [{ id: issueId, title: 'Unowned issue', properties: { priority: 'urgent' } }] },
      { rows: [{ id: issueId, title: 'Unowned issue', assignee_id: assigneeId, updated_at: new Date('2026-05-28T12:00:01Z') }] },
      { rows: [pendingProposal({ status: 'executed', target_user_id: assigneeId, payload: { assignee_id: assigneeId } })] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE documents'),
      [issueId, workspaceId, JSON.stringify({ priority: 'urgent', assignee_id: assigneeId })]
    );
    expect(logDocumentChange).toHaveBeenCalledWith(
      issueId,
      'assignee_id',
      null,
      assigneeId,
      approverId,
      'fleetgraph',
      client
    );
    expect(broadcastToUser).toHaveBeenCalledWith(approverId, 'fleetgraph:updated', expect.any(Object));
  });

  it('rejects stale assign_issue proposals without mutating the issue', async () => {
    const client = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [{ id: 'membership' }] },
      { rows: [{ id: issueId, title: 'Already owned issue', properties: { assignee_id: approverId } }] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    } satisfies Partial<FleetGraphActionError>);

    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE documents'), expect.anything());
  });

  it('marks pending proposals rejected without executing them', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce(({ rows: [
      pendingProposal({ status: 'rejected' }),
    ] } as any));

    const result = await rejectFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('rejected');
    expect(pool.query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'rejected'"),
      [actionId, workspaceId, approverId]
    );
  });

  function pendingProposal(overrides: Record<string, unknown> = {}) {
    return {
      id: actionId,
      workspace_id: workspaceId,
      run_id: runId,
      finding_id: findingId,
      action_type: 'assign_issue',
      target_document_id: issueId,
      target_user_id: assigneeId,
      payload: {},
      preconditions: {},
      status: 'pending',
      error: null,
      created_at: new Date('2026-05-28T12:00:00Z'),
      updated_at: new Date('2026-05-28T12:00:00Z'),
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
