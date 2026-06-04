import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
  },
}));

import { pool } from '../db/client.js';
import {
  getFleetGraphAgentContextSnapshot,
  getFleetGraphAgentUseCaseContext,
  getFleetGraphProactiveCandidates,
} from './fleetgraph.js';

describe('FleetGraph public visibility filters', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const documentId = '00000000-0000-4000-8000-000000000002';

  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
  });

  it('limits public proactive candidates to workspace-visible issues and projects', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    await getFleetGraphProactiveCandidates(workspaceId, { publicVisibleOnly: true });

    expect(vi.mocked(pool.query)).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(pool.query).mock.calls) {
      const sql = String(call[0]);
      expect(sql).toContain("AND i.visibility = 'workspace'");
      expect(sql).toContain("AND p.visibility = 'workspace'");
    }
  });

  it('returns null for public context documents that are not workspace-visible', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({
        rows: [{ id: workspaceId, name: 'Workspace', sprint_start_date: '2026-01-01' }],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    const snapshot = await getFleetGraphAgentContextSnapshot({
      workspaceId,
      documentId,
      publicVisibleOnly: true,
    });

    expect(snapshot.context).toBeNull();
    expect(String(vi.mocked(pool.query).mock.calls[1]?.[0])).toContain("AND visibility = 'workspace'");
  });

  it('filters public context associations and related documents to workspace-visible documents', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce({
        rows: [{ id: workspaceId, name: 'Workspace', sprint_start_date: '2026-01-01' }],
      } as never)
      .mockResolvedValueOnce({
        rows: [{
          id: documentId,
          document_type: 'issue',
          title: 'Public issue',
          properties: {},
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          updated_at: new Date('2026-01-01T00:00:00.000Z'),
        }],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    await getFleetGraphAgentContextSnapshot({
      workspaceId,
      documentId,
      publicVisibleOnly: true,
    });

    expect(String(vi.mocked(pool.query).mock.calls[2]?.[0])).toContain("AND d.visibility = 'workspace'");
    expect(String(vi.mocked(pool.query).mock.calls[3]?.[0])).toContain("AND d.visibility = 'workspace'");
  });

  it('limits public weekly-plan use-case context reads to workspace-visible documents', async () => {
    const personId = '00000000-0000-4000-8000-000000000003';
    const projectId = '00000000-0000-4000-8000-000000000004';
    vi.mocked(pool.query)
      .mockResolvedValueOnce({
        rows: [{ id: workspaceId, name: 'Workspace', sprint_start_date: '2026-01-01' }],
      } as never)
      .mockResolvedValueOnce({
        rows: [{
          id: documentId,
          document_type: 'weekly_plan',
          title: 'Public plan',
          properties: { person_id: personId, project_id: projectId, week_number: 12 },
          content: { type: 'doc', content: [{ type: 'paragraph' }] },
          updated_at: new Date('2026-01-01T00:00:00.000Z'),
        }],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({
        rows: [{
          id: personId,
          document_type: 'person',
          title: 'Person',
          properties: { user_id: '00000000-0000-4000-8000-000000000005' },
          content: null,
          updated_at: new Date('2026-01-01T00:00:00.000Z'),
        }],
      } as never)
      .mockResolvedValueOnce({
        rows: [{
          id: projectId,
          document_type: 'project',
          title: 'Project',
          properties: {},
          content: null,
          updated_at: new Date('2026-01-01T00:00:00.000Z'),
        }],
      } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [] } as never)
      .mockResolvedValueOnce({ rows: [] } as never);

    await getFleetGraphAgentUseCaseContext({
      workspaceId,
      documentId,
      useCase: 'weekly_plan_quality',
      userMessage: 'Check plan quality',
      publicVisibleOnly: true,
    });

    const sql = vi.mocked(pool.query).mock.calls.map((call) => String(call[0])).join('\n');
    expect(sql).toContain("AND visibility = 'workspace'");
    expect(sql).toContain("AND i.visibility = 'workspace'");
    expect(sql).toContain("AND sprint.visibility = 'workspace'");
  });
});
