import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
  },
}));

import { pool } from '../db/client.js';
import { resolveFleetGraphRoles } from './fleetgraph-roles.js';

describe('resolveFleetGraphRoles', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const creatorUserId = '00000000-0000-4000-8000-000000000002';
  const ownerUserId = '00000000-0000-4000-8000-000000000003';
  const adminUserId = '00000000-0000-4000-8000-000000000004';
  const managerUserId = '00000000-0000-4000-8000-000000000005';
  const projectId = '00000000-0000-4000-8000-000000000006';
  const ownerPersonId = '00000000-0000-4000-8000-000000000007';
  const adminPersonId = '00000000-0000-4000-8000-000000000008';
  const managerPersonId = '00000000-0000-4000-8000-000000000009';

  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
  });

  it('targets project RACI before creator/admin for unowned high-priority issues', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce(({ rows: [
        memberRow(creatorUserId, 'Creator', 'member', null),
        memberRow(ownerUserId, 'Project Owner', 'member', ownerPersonId),
        memberRow(adminUserId, 'Admin', 'admin', adminPersonId),
      ] } as any))
      .mockResolvedValueOnce(({ rows: [{
        id: projectId,
        document_type: 'project',
        title: 'Project',
        properties: {
          owner_id: ownerUserId,
        },
      }] } as any));

    const result = await resolveFleetGraphRoles(workspaceId, {
      policy: 'unowned_high_priority_issue',
      issue: { creatorUserId },
      projectId,
      documentIds: [projectId],
    });

    expect(result.targetUserId).toBe(ownerUserId);
    expect(result.targetSource).toBe('project.owner');
    expect(result.evidence.candidates.map((candidate) => candidate.user_id)).toContain(adminUserId);
  });

  it('maps weekly person document references to users and reports-to supervisors', async () => {
    vi.mocked(pool.query)
      .mockResolvedValueOnce(({ rows: [
        memberRow(ownerUserId, 'Plan Owner', 'member', ownerPersonId, managerUserId),
        memberRow(managerUserId, 'Manager', 'member', managerPersonId),
      ] } as any))
      .mockResolvedValueOnce(({ rows: [] } as any));

    const result = await resolveFleetGraphRoles(workspaceId, {
      policy: 'weekly_plan_quality',
      week: { personDocumentId: ownerPersonId },
    });

    expect(result.targetUserId).toBe(ownerUserId);
    expect(result.candidates.find((candidate) => candidate.userId === managerUserId)?.sources)
      .toContain('week.reports_to');
  });
});

function memberRow(
  userId: string,
  name: string,
  workspaceRole: 'admin' | 'member',
  personDocumentId: string | null,
  reportsToUserId: string | null = null
) {
  return {
    user_id: userId,
    name,
    email: `${name.toLowerCase().replace(/\s+/g, '.')}@ship.local`,
    workspace_role: workspaceRole,
    person_document_id: personDocumentId,
    person_title: personDocumentId ? name : null,
    reports_to_user_id: reportsToUserId,
  };
}
