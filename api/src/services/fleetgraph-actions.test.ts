import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdkMocks = vi.hoisted(() => ({
  assignIssue: vi.fn(),
  shipClient: vi.fn(),
  ShipApiError: class ShipApiError extends Error {
    code: string;
    status: number;
    details: unknown;
    requestId: string;

    constructor(response: { code: string; message: string; details: unknown; request_id: string }, status: number) {
      super(response.message);
      this.name = 'ShipApiError';
      this.code = response.code;
      this.status = status;
      this.details = response.details;
      this.requestId = response.request_id;
    }
  },
}));

vi.mock('@ship/sdk', () => {
  return {
    ShipApiError: sdkMocks.ShipApiError,
    ShipClient: sdkMocks.shipClient.mockImplementation(function ShipClient() {
      return {
        issues: {
          assign: sdkMocks.assignIssue,
        },
      };
    }),
  };
});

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
  const oauthAppId = '00000000-0000-4000-8000-000000000008';
  const previousEnv = {
    FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED: process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED,
    FLEETGRAPH_PUBLIC_API_BASE_URL: process.env.FLEETGRAPH_PUBLIC_API_BASE_URL,
    SHIP_PUBLIC_API_BASE_URL: process.env.SHIP_PUBLIC_API_BASE_URL,
    SHIP_URL: process.env.SHIP_URL,
    APP_BASE_URL: process.env.APP_BASE_URL,
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
  };

  beforeEach(() => {
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    vi.mocked(pool.connect).mockReset();
    vi.mocked(pool.query).mockReset();
    vi.mocked(broadcastToUser).mockReset();
    vi.mocked(logDocumentChange).mockReset();
    sdkMocks.assignIssue.mockReset();
    sdkMocks.shipClient.mockClear();
  });

  it('executes assign_issue through the legacy direct path only when explicitly enabled', async () => {
    process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED = 'true';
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

  it('rejects stale assign_issue proposals without mutating the issue on the legacy direct path', async () => {
    process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED = 'true';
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

  it('dispatches approvals through the SDK public API path by default', async () => {
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    const reserveClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    const executeClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ status: 'executed', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect)
      .mockResolvedValueOnce(reserveClient as never)
      .mockResolvedValueOnce(executeClient as never);
    mockFleetGraphPublicApiTokenQueries();
    sdkMocks.assignIssue.mockResolvedValue({
      id: issueId,
      title: 'Assigned issue',
      assignee_id: assigneeId,
      updated_at: '2026-05-28T12:00:01Z',
    });

    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(sdkMocks.shipClient).toHaveBeenCalled();
    expect(sdkMocks.assignIssue).toHaveBeenCalledWith(issueId, { assignee_id: assigneeId });
    expect(reserveClient.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE documents'), expect.anything());
  });

  it('does not execute or fail an already reserved public API approval', async () => {
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    const client = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await expect(approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    })).rejects.toMatchObject({
      code: 'ACTION_NOT_PENDING',
    } satisfies Partial<FleetGraphActionError>);

    expect(sdkMocks.assignIssue).not.toHaveBeenCalled();
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'failed'"),
      expect.anything()
    );
  });

  it('uses the API server port as the public API base URL default', async () => {
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    delete process.env.FLEETGRAPH_PUBLIC_API_BASE_URL;
    delete process.env.SHIP_PUBLIC_API_BASE_URL;
    delete process.env.SHIP_URL;
    process.env.PORT = '3845';

    const reserveClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    const executeClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ status: 'executed', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect)
      .mockResolvedValueOnce(reserveClient as never)
      .mockResolvedValueOnce(executeClient as never);
    mockFleetGraphPublicApiTokenQueries();
    sdkMocks.assignIssue.mockResolvedValue({
      id: issueId,
      title: 'Assigned issue',
      assignee_id: assigneeId,
      updated_at: '2026-05-28T12:00:01Z',
    });

    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(sdkMocks.shipClient).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://localhost:3845',
    }));
    expect(sdkMocks.assignIssue).toHaveBeenCalledWith(issueId, { assignee_id: assigneeId });
  });

  it('reconciles public API assignments when proposal finalization fails once', async () => {
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;

    const reserveClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    const failingExecuteClient = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(new Error('transient finalization failure'))
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };
    const retryExecuteClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ status: 'executed', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect)
      .mockResolvedValueOnce(reserveClient as never)
      .mockResolvedValueOnce(failingExecuteClient as never)
      .mockResolvedValueOnce(retryExecuteClient as never);
    mockFleetGraphPublicApiTokenQueries({ rows: [{ exists: 1 }] });
    sdkMocks.assignIssue.mockResolvedValue({
      id: issueId,
      title: 'Assigned issue',
      assignee_id: assigneeId,
      updated_at: '2026-05-28T12:00:01Z',
    });

    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(sdkMocks.assignIssue).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'failed'"),
      expect.anything()
    );
  });

  it('finalizes retried public API approvals when the issue is already assigned', async () => {
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;

    const reserveClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    const executeClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ status: 'executed', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect)
      .mockResolvedValueOnce(reserveClient as never)
      .mockResolvedValueOnce(executeClient as never);
    mockFleetGraphPublicApiTokenQueries({ rows: [{ exists: 1 }] });
    sdkMocks.assignIssue.mockRejectedValue(new sdkMocks.ShipApiError({
      code: 'validation_failed',
      message: 'Issue already has an assignee',
      details: { service_code: 'PRECONDITION_FAILED' },
      request_id: 'req_retry_assigned',
    }, 409));

    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'failed'"),
      expect.anything()
    );
  });

  it('fails closed in production when public API base URL is not configured', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    delete process.env.FLEETGRAPH_PUBLIC_API_BASE_URL;
    delete process.env.SHIP_PUBLIC_API_BASE_URL;
    delete process.env.SHIP_URL;
    delete process.env.APP_BASE_URL;
    delete process.env.PORT;

    const reserveClient = mockClient([
      { rows: [] },
      { rows: [pendingProposal({ payload: { assignee_id: assigneeId } })] },
      { rows: [pendingProposal({ status: 'approved', payload: { assignee_id: assigneeId } })] },
      { rows: [] },
    ]);
    vi.mocked(pool.connect).mockResolvedValueOnce(reserveClient as never);
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);

    await expect(approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    })).rejects.toMatchObject({
      code: 'PUBLIC_API_BASE_URL_REQUIRED',
    } satisfies Partial<FleetGraphActionError>);

    expect(pool.query).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO oauth_access_tokens'),
      expect.anything()
    );
    expect(sdkMocks.assignIssue).not.toHaveBeenCalled();
  });

  it('rejects the legacy direct action escape hatch in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED = 'true';

    await expect(approveFleetGraphActionProposal({
      workspaceId,
      userId: approverId,
      actionId,
    })).rejects.toMatchObject({
      code: 'LEGACY_DIRECT_ACTIONS_DISABLED',
    } satisfies Partial<FleetGraphActionError>);

    expect(sdkMocks.assignIssue).not.toHaveBeenCalled();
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

  function mockFleetGraphPublicApiTokenQueries(...afterTokenResults: Array<{ rows: unknown[] }>) {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({ rows: [{ id: oauthAppId }] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    for (const result of afterTokenResults) {
      vi.mocked(pool.query).mockResolvedValueOnce(result as never);
    }
  }
});

function mockClient(results: Array<{ rows: unknown[] }>) {
  return {
    query: vi.fn()
      .mockImplementation(() => Promise.resolve(results.shift() ?? { rows: [] })),
    release: vi.fn(),
  };
}
