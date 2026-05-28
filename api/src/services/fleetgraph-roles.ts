import { pool } from '../db/client.js';

export type FleetGraphNotificationPolicy =
  | 'stale_issue'
  | 'unowned_high_priority_issue'
  | 'weekly_plan_quality'
  | 'retro_evidence_check'
  | 'director_risk_summary';

export interface FleetGraphRoleContext {
  policy: FleetGraphNotificationPolicy;
  issue?: {
    assigneeUserId?: string | null;
    creatorUserId?: string | null;
  };
  projectId?: string | null;
  programId?: string | null;
  week?: {
    personDocumentId?: string | null;
    ownerUserId?: string | null;
  };
  documentIds?: string[];
}

export interface FleetGraphResolvedUser {
  userId: string;
  name: string;
  email: string;
  workspaceRole: 'admin' | 'member';
  personDocumentId: string | null;
  personTitle: string | null;
  sources: string[];
}

export interface FleetGraphRoleResolution {
  targetUserId: string | null;
  targetSource: string | null;
  targetUser: FleetGraphResolvedUser | null;
  candidates: FleetGraphResolvedUser[];
  evidence: {
    policy: FleetGraphNotificationPolicy;
    selected_source: string | null;
    selected_user_id: string | null;
    candidates: Array<{
      user_id: string;
      name: string;
      email: string;
      workspace_role: 'admin' | 'member';
      person_document_id: string | null;
      sources: string[];
    }>;
  };
}

interface WorkspaceMember {
  userId: string;
  name: string;
  email: string;
  workspaceRole: 'admin' | 'member';
  personDocumentId: string | null;
  personTitle: string | null;
  reportsToUserId: string | null;
}

interface RoleDocument {
  id: string;
  document_type: string;
  title: string;
  properties: Record<string, unknown>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const POLICY_PRIORITY: Record<FleetGraphNotificationPolicy, string[]> = {
  stale_issue: [
    'issue.assignee',
    'project.owner',
    'project.accountable',
    'program.owner',
    'program.accountable',
    'issue.creator',
    'workspace.admin',
  ],
  unowned_high_priority_issue: [
    'project.owner',
    'project.accountable',
    'program.owner',
    'program.accountable',
    'issue.creator',
    'workspace.admin',
  ],
  weekly_plan_quality: [
    'week.person',
    'week.reports_to',
    'project.owner',
    'project.accountable',
    'program.owner',
    'program.accountable',
    'workspace.admin',
  ],
  retro_evidence_check: [
    'week.person',
    'week.reports_to',
    'project.owner',
    'project.accountable',
    'program.owner',
    'program.accountable',
    'workspace.admin',
  ],
  director_risk_summary: [
    'project.accountable',
    'program.accountable',
    'project.owner',
    'program.owner',
    'workspace.admin',
  ],
};

export async function resolveFleetGraphRoles(
  workspaceId: string,
  context: FleetGraphRoleContext
): Promise<FleetGraphRoleResolution> {
  const members = await getWorkspaceMembers(workspaceId);
  const userById = new Map(members.map((member) => [member.userId, member]));
  const personById = new Map(
    members
      .filter((member) => member.personDocumentId)
      .map((member) => [member.personDocumentId as string, member])
  );

  const documents = await getRoleDocuments(workspaceId, context);
  const candidateMap = new Map<string, FleetGraphResolvedUser>();

  const addReference = (ref: unknown, source: string) => {
    for (const id of normalizeReferenceIds(ref)) {
      const member = userById.get(id) || personById.get(id);
      if (!member) continue;
      addCandidate(candidateMap, member, source);
    }
  };

  addReference(context.issue?.assigneeUserId, 'issue.assignee');
  addReference(context.issue?.creatorUserId, 'issue.creator');
  addReference(context.week?.ownerUserId, 'week.owner');
  addReference(context.week?.personDocumentId, 'week.person');

  const weekPerson = context.week?.personDocumentId
    ? personById.get(context.week.personDocumentId)
    : null;
  if (weekPerson?.reportsToUserId) {
    addReference(weekPerson.reportsToUserId, 'week.reports_to');
  }

  for (const document of documents) {
    const namespace = document.document_type === 'program' ? 'program' : 'project';
    addReference(document.properties.owner_id, `${namespace}.owner`);
    addReference(document.properties.accountable_id, `${namespace}.accountable`);
    addReference(document.properties.consulted_ids, `${namespace}.consulted`);
    addReference(document.properties.informed_ids, `${namespace}.informed`);
  }

  for (const member of members.filter((candidate) => candidate.workspaceRole === 'admin')) {
    addCandidate(candidateMap, member, 'workspace.admin');
  }

  const candidates = Array.from(candidateMap.values());
  const selected = selectTargetCandidate(context.policy, candidates);

  return {
    targetUserId: selected?.userId ?? null,
    targetSource: selected?.source ?? null,
    targetUser: selected?.candidate ?? null,
    candidates,
    evidence: {
      policy: context.policy,
      selected_source: selected?.source ?? null,
      selected_user_id: selected?.userId ?? null,
      candidates: candidates.map((candidate) => ({
        user_id: candidate.userId,
        name: candidate.name,
        email: candidate.email,
        workspace_role: candidate.workspaceRole,
        person_document_id: candidate.personDocumentId,
        sources: candidate.sources,
      })),
    },
  };
}

async function getWorkspaceMembers(workspaceId: string): Promise<WorkspaceMember[]> {
  const result = await pool.query(
    `SELECT
       u.id AS user_id,
       u.name,
       u.email,
       wm.role AS workspace_role,
       person.id AS person_document_id,
       person.title AS person_title,
       person.properties->>'reports_to' AS reports_to_user_id
     FROM workspace_memberships wm
     JOIN users u ON u.id = wm.user_id
     LEFT JOIN LATERAL (
       SELECT p.id, p.title, p.properties
       FROM documents p
       WHERE p.workspace_id = wm.workspace_id
         AND p.document_type = 'person'
         AND p.properties->>'user_id' = u.id::text
         AND p.archived_at IS NULL
         AND p.deleted_at IS NULL
       ORDER BY p.created_at ASC
       LIMIT 1
     ) person ON true
     WHERE wm.workspace_id = $1
     ORDER BY wm.role = 'admin' DESC, u.name ASC`,
    [workspaceId]
  );

  return result.rows.map((row) => ({
    userId: String(row.user_id),
    name: row.name || 'Unknown user',
    email: row.email || '',
    workspaceRole: row.workspace_role === 'admin' ? 'admin' : 'member',
    personDocumentId: row.person_document_id ? String(row.person_document_id) : null,
    personTitle: row.person_title || null,
    reportsToUserId: row.reports_to_user_id && UUID_PATTERN.test(row.reports_to_user_id)
      ? row.reports_to_user_id
      : null,
  }));
}

async function getRoleDocuments(
  workspaceId: string,
  context: FleetGraphRoleContext
): Promise<RoleDocument[]> {
  const ids = new Set<string>();
  for (const id of [context.projectId, context.programId, ...(context.documentIds || [])]) {
    if (typeof id === 'string' && UUID_PATTERN.test(id)) ids.add(id);
  }

  if (ids.size === 0) return [];

  const result = await pool.query(
    `SELECT id, document_type, title, properties
     FROM documents
     WHERE workspace_id = $1
       AND id = ANY($2::uuid[])
       AND document_type IN ('project', 'program')
       AND archived_at IS NULL
       AND deleted_at IS NULL`,
    [workspaceId, Array.from(ids)]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled',
    properties: row.properties || {},
  }));
}

function normalizeReferenceIds(value: unknown): string[] {
  if (typeof value === 'string') {
    return UUID_PATTERN.test(value) ? [value] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap(normalizeReferenceIds);
  }
  return [];
}

function addCandidate(
  candidateMap: Map<string, FleetGraphResolvedUser>,
  member: WorkspaceMember,
  source: string
) {
  const existing = candidateMap.get(member.userId);
  if (existing) {
    if (!existing.sources.includes(source)) existing.sources.push(source);
    return;
  }

  candidateMap.set(member.userId, {
    userId: member.userId,
    name: member.name,
    email: member.email,
    workspaceRole: member.workspaceRole,
    personDocumentId: member.personDocumentId,
    personTitle: member.personTitle,
    sources: [source],
  });
}

function selectTargetCandidate(
  policy: FleetGraphNotificationPolicy,
  candidates: FleetGraphResolvedUser[]
): { userId: string; source: string; candidate: FleetGraphResolvedUser } | null {
  const sourcePriority = POLICY_PRIORITY[policy];
  for (const source of sourcePriority) {
    const candidate = candidates.find((item) => item.sources.includes(source));
    if (candidate) {
      return { userId: candidate.userId, source, candidate };
    }
  }
  return null;
}
