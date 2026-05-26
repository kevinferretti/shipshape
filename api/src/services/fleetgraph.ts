import { randomUUID } from 'crypto';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import { extractText } from '../utils/document-content.js';

export type FleetGraphTriggerType = 'proactive' | 'on_demand';
export type FleetGraphSeverity = 'low' | 'medium' | 'high' | 'critical';

interface FleetGraphRunInput {
  workspaceId: string;
  triggerType: FleetGraphTriggerType;
  triggerSource: string;
  actorUserId?: string | null;
  contextDocumentId?: string | null;
  userMessage?: string | null;
}

interface WorkspaceSnapshot {
  id: string;
  name: string;
  sprint_start_date: string;
}

interface DocumentContext {
  id: string;
  document_type: string;
  title: string;
  properties: Record<string, unknown>;
  updated_at: string;
  content_text: string;
  associations: Array<{ id: string; type: string; title: string; document_type: string }>;
  related_documents: Array<{
    id: string;
    document_type: string;
    title: string;
    properties: Record<string, unknown>;
    updated_at: string;
  }>;
}

type ProactiveCandidateType = 'stale_issue' | 'unowned_high_priority_issue';

interface IssueRiskCandidate {
  candidate_key: string;
  candidate_type: ProactiveCandidateType;
  id: string;
  title: string;
  ticket_number: number | null;
  state: string;
  priority: string | null;
  assignee_id: string | null;
  assignee_name: string | null;
  project_id: string | null;
  project_title: string | null;
  accountable_id: string | null;
  accountable_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: string;
  hours_since_update: number;
  content_text: string;
}

interface FleetGraphFindingDraft {
  finding_type: string;
  severity: FleetGraphSeverity;
  title: string;
  summary: string;
  rationale: string;
  recommendation: string;
  target_document_id: string | null;
  target_user_id: string | null;
  dedupe_key: string;
  evidence: Record<string, unknown>;
  requires_human: boolean;
}

interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

interface ChatAnswer {
  answer: string;
  proposed_actions: Array<{
    label: string;
    description: string;
    requires_confirmation: boolean;
  }>;
}

interface ResolvedReference {
  name: string;
  email?: string;
  document_type?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_PROPERTY_KEYS = new Set([
  'assignee_id',
  'owner_id',
  'accountable_id',
  'person_id',
  'user_id',
]);

const FleetGraphState = Annotation.Root({
  runId: Annotation<string>(),
  workspaceId: Annotation<string>(),
  triggerType: Annotation<FleetGraphTriggerType>(),
  triggerSource: Annotation<string>(),
  actorUserId: Annotation<string | null>(),
  contextDocumentId: Annotation<string | null>(),
  userMessage: Annotation<string | null>(),
  workspace: Annotation<WorkspaceSnapshot | null>(),
  context: Annotation<DocumentContext | null>(),
  candidates: Annotation<IssueRiskCandidate[]>(),
  findings: Annotation<FleetGraphFindingDraft[]>(),
  chatAnswer: Annotation<ChatAnswer | null>(),
  branch: Annotation<string | null>(),
  tokenUsage: Annotation<TokenUsage>(),
});

type FleetGraphStateType = typeof FleetGraphState.State;

function getFleetGraphModelName(): string {
  return process.env.FLEETGRAPH_OPENAI_MODEL || 'gpt-5.4-mini';
}

function requireOpenAiConfigured(): void {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('FleetGraph requires OPENAI_API_KEY for reasoning nodes.');
  }
}

function createModel(): ChatOpenAI {
  requireOpenAiConfigured();
  return new ChatOpenAI({
    model: getFleetGraphModelName(),
    maxTokens: 1400,
  });
}

function messageContentToString(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && 'text' in part) {
          return String((part as { text: unknown }).text);
        }
        return '';
      })
      .join('');
  }
  return String(content ?? '');
}

function extractJsonObject<T>(raw: string): T {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced?.[1] ?? trimmed;
  const objectMatch = candidate.match(/\{[\s\S]*\}/);
  if (!objectMatch) {
    throw new Error('FleetGraph model response did not contain a JSON object.');
  }
  return JSON.parse(objectMatch[0]) as T;
}

function getUsage(response: unknown): TokenUsage {
  const usage = (response as { usage_metadata?: Record<string, unknown> }).usage_metadata;
  const input = Number(usage?.input_tokens ?? usage?.prompt_tokens ?? 0);
  const output = Number(usage?.output_tokens ?? usage?.completion_tokens ?? 0);
  const total = Number(usage?.total_tokens ?? input + output);
  return {
    input_tokens: Number.isFinite(input) ? input : 0,
    output_tokens: Number.isFinite(output) ? output : 0,
    total_tokens: Number.isFinite(total) ? total : 0,
  };
}

function mergeUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
  };
}

async function initializeRun(state: FleetGraphStateType) {
  await pool.query<never>(
    `INSERT INTO fleetgraph_runs (
       id, workspace_id, trigger_type, trigger_source, actor_user_id,
       context_document_id, status, model, input_summary
     )
     VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $8)`,
    [
      state.runId,
      state.workspaceId,
      state.triggerType,
      state.triggerSource,
      state.actorUserId,
      state.contextDocumentId,
      getFleetGraphModelName(),
      state.userMessage || null,
    ]
  );

  return { branch: 'initialized' };
}

async function fetchContext(state: FleetGraphStateType) {
  const workspaceResult = await pool.query(
    `SELECT id, name, sprint_start_date::text
     FROM workspaces
     WHERE id = $1 AND archived_at IS NULL`,
    [state.workspaceId]
  );

  if (workspaceResult.rows.length === 0) {
    throw new Error('Workspace not found for FleetGraph run.');
  }

  const workspace = workspaceResult.rows[0] as WorkspaceSnapshot;
  const context = state.contextDocumentId
    ? await getDocumentContext(state.workspaceId, state.contextDocumentId)
    : null;

  return {
    workspace,
    context,
    branch: state.triggerType === 'on_demand' ? 'on_demand_context_loaded' : 'proactive_context_loaded',
  };
}

function routeAfterContext(state: FleetGraphStateType): 'answerOnDemand' | 'fetchProactiveCandidates' {
  return state.triggerType === 'on_demand' ? 'answerOnDemand' : 'fetchProactiveCandidates';
}

async function fetchProactiveCandidates(state: FleetGraphStateType) {
  const staleHours = Number.parseInt(process.env.FLEETGRAPH_STALE_ISSUE_HOURS || '48', 10);
  const staleIssues = await pool.query(
    `WITH issue_projects AS (
       SELECT da.document_id, da.related_id AS project_id
       FROM document_associations da
       WHERE da.relationship_type = 'project'
     )
     SELECT
       i.id,
       i.title,
       i.ticket_number,
       COALESCE(i.properties->>'state', 'backlog') AS state,
       i.properties->>'priority' AS priority,
       i.properties->>'assignee_id' AS assignee_id,
       assignee.name AS assignee_name,
       p.id AS project_id,
       p.title AS project_title,
       p.properties->>'accountable_id' AS accountable_id,
       accountable.name AS accountable_name,
       i.created_by,
       creator.name AS created_by_name,
       i.updated_at,
       EXTRACT(EPOCH FROM (now() - i.updated_at)) / 3600 AS hours_since_update,
       i.content
     FROM documents i
     LEFT JOIN users assignee ON assignee.id::text = i.properties->>'assignee_id'
     LEFT JOIN issue_projects ip ON ip.document_id = i.id
     LEFT JOIN documents p ON p.id = ip.project_id AND p.document_type = 'project'
     LEFT JOIN users accountable ON accountable.id::text = p.properties->>'accountable_id'
     LEFT JOIN users creator ON creator.id = i.created_by
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND COALESCE(i.properties->>'state', '') = 'in_progress'
       AND NOT (
         COALESCE(i.properties->>'priority', '') IN ('high', 'critical')
         AND NULLIF(i.properties->>'assignee_id', '') IS NULL
       )
       AND i.updated_at < now() - ($2::text || ' hours')::interval
       AND NOT EXISTS (
         SELECT 1
         FROM fleetgraph_findings f
         WHERE f.workspace_id = i.workspace_id
           AND f.dedupe_key = 'stale-issue:' || i.id::text
           AND (
             (
               f.status = 'open'
               AND f.snoozed_until IS NOT NULL
               AND f.snoozed_until > now()
             )
             OR (
               f.status IN ('resolved', 'dismissed')
               AND COALESCE(f.resolved_at, f.updated_at) >= i.updated_at
             )
           )
       )
     ORDER BY i.updated_at ASC
     LIMIT 10`,
    [state.workspaceId, staleHours]
  );

  const unownedHighPriorityIssues = await pool.query(
    `WITH issue_projects AS (
       SELECT da.document_id, da.related_id AS project_id
       FROM document_associations da
       WHERE da.relationship_type = 'project'
     )
     SELECT
       i.id,
       i.title,
       i.ticket_number,
       COALESCE(i.properties->>'state', 'backlog') AS state,
       i.properties->>'priority' AS priority,
       NULLIF(i.properties->>'assignee_id', '') AS assignee_id,
       p.id AS project_id,
       p.title AS project_title,
       p.properties->>'accountable_id' AS accountable_id,
       accountable.name AS accountable_name,
       i.created_by,
       creator.name AS created_by_name,
       i.updated_at,
       EXTRACT(EPOCH FROM (now() - i.updated_at)) / 3600 AS hours_since_update,
       i.content
     FROM documents i
     LEFT JOIN issue_projects ip ON ip.document_id = i.id
     LEFT JOIN documents p ON p.id = ip.project_id AND p.document_type = 'project'
     LEFT JOIN users accountable ON accountable.id::text = p.properties->>'accountable_id'
     LEFT JOIN users creator ON creator.id = i.created_by
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND COALESCE(i.properties->>'state', '') NOT IN ('done', 'cancelled')
       AND COALESCE(i.properties->>'priority', '') IN ('high', 'critical')
       AND NULLIF(i.properties->>'assignee_id', '') IS NULL
       AND NOT EXISTS (
         SELECT 1
         FROM fleetgraph_findings f
         WHERE f.workspace_id = i.workspace_id
           AND f.dedupe_key = 'unowned-high-priority-issue:' || i.id::text
           AND (
             (
               f.status = 'open'
               AND f.snoozed_until IS NOT NULL
               AND f.snoozed_until > now()
             )
             OR (
               f.status IN ('resolved', 'dismissed')
               AND COALESCE(f.resolved_at, f.updated_at) >= i.updated_at
             )
           )
       )
     ORDER BY i.updated_at ASC
     LIMIT 10`,
    [state.workspaceId]
  );

  const staleCandidates: IssueRiskCandidate[] = staleIssues.rows.map((row) => ({
    candidate_key: `stale-issue:${row.id}`,
    candidate_type: 'stale_issue',
    id: String(row.id),
    title: row.title || 'Untitled issue',
    ticket_number: row.ticket_number ?? null,
    state: row.state,
    priority: row.priority ?? null,
    assignee_id: row.assignee_id ?? null,
    assignee_name: row.assignee_name ?? null,
    project_id: row.project_id ?? null,
    project_title: row.project_title ?? null,
    accountable_id: row.accountable_id ?? null,
    accountable_name: row.accountable_name ?? null,
    created_by: row.created_by ?? null,
    created_by_name: row.created_by_name ?? null,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    hours_since_update: Math.round(Number(row.hours_since_update || 0)),
    content_text: extractText(row.content).slice(0, 2000),
  }));

  const unownedCandidates: IssueRiskCandidate[] = unownedHighPriorityIssues.rows.map((row) => ({
    candidate_key: `unowned-high-priority-issue:${row.id}`,
    candidate_type: 'unowned_high_priority_issue',
    id: String(row.id),
    title: row.title || 'Untitled issue',
    ticket_number: row.ticket_number ?? null,
    state: row.state,
    priority: row.priority ?? null,
    assignee_id: row.assignee_id ?? null,
    assignee_name: null,
    project_id: row.project_id ?? null,
    project_title: row.project_title ?? null,
    accountable_id: row.accountable_id ?? null,
    accountable_name: row.accountable_name ?? null,
    created_by: row.created_by ?? null,
    created_by_name: row.created_by_name ?? null,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    hours_since_update: Math.round(Number(row.hours_since_update || 0)),
    content_text: extractText(row.content).slice(0, 2000),
  }));

  const unownedIssueIds = new Set(unownedCandidates.map((candidate) => candidate.id));
  const candidates = [
    ...staleCandidates.filter((candidate) => !unownedIssueIds.has(candidate.id)),
    ...unownedCandidates,
  ];

  return {
    candidates,
    branch: candidates.length > 0 ? 'proactive_candidates_found' : 'proactive_no_candidates',
  };
}

function routeAfterCandidates(state: FleetGraphStateType): 'reasonProactive' | 'completeRun' {
  return state.candidates.length > 0 ? 'reasonProactive' : 'completeRun';
}

async function reasonProactive(state: FleetGraphStateType) {
  const model = createModel();
  const prompt = {
    workspace: state.workspace,
    detection: 'project_risk_signals',
    stale_issue_candidates: state.candidates
      .filter((candidate) => candidate.candidate_type === 'stale_issue')
      .map((candidate) => ({
        candidate_id: candidate.candidate_key,
        title: candidate.title,
        ticket_number: candidate.ticket_number,
        state: candidate.state,
        priority: candidate.priority,
        assignee_name: candidate.assignee_name,
        project_title: candidate.project_title,
        accountable_name: candidate.accountable_name,
        updated_at: candidate.updated_at,
        hours_since_update: candidate.hours_since_update,
        issue_text_excerpt: candidate.content_text,
      })),
    unowned_high_priority_candidates: state.candidates
      .filter((candidate) => candidate.candidate_type === 'unowned_high_priority_issue')
      .map((candidate) => ({
        candidate_id: candidate.candidate_key,
        title: candidate.title,
        ticket_number: candidate.ticket_number,
        state: candidate.state,
        priority: candidate.priority,
        project_title: candidate.project_title,
        accountable_name: candidate.accountable_name,
        created_by_name: candidate.created_by_name,
        updated_at: candidate.updated_at,
        hours_since_update: candidate.hours_since_update,
        issue_text_excerpt: candidate.content_text,
      })),
  };

  const response = await model.invoke([
    {
      role: 'system',
      content: [
        'You are FleetGraph, a project intelligence agent inside Ship.',
        'Your job is to decide which project risk signals are worth notifying a team member about.',
        'Return only JSON. Do not update Ship data. A human must approve any state-changing action.',
        'Use severity high only when the issue appears blocking, overdue, or project-critical.',
        'High-priority active issues without an assignee should usually surface unless the context clearly says ownership is intentionally deferred.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `Analyze these real Ship issues and produce findings.\n\n${JSON.stringify(prompt, null, 2)}\n\nReturn JSON in this shape:\n{"findings":[{"candidate_id":"candidate_id from input","severity":"low|medium|high|critical","title":"short title","summary":"what is wrong","rationale":"why this should surface now","recommendation":"specific next human decision"}]}`,
    },
  ], {
    tags: ['fleetgraph', 'proactive', 'project_risk'],
    metadata: {
      workspace_id: state.workspaceId,
      run_id: state.runId,
      trigger_source: state.triggerSource,
    },
  });

  const parsed = extractJsonObject<{ findings?: Array<Record<string, unknown>> }>(
    messageContentToString(response.content)
  );

  const candidateById = new Map(state.candidates.map((candidate) => [candidate.id, candidate]));
  const candidateByKey = new Map(state.candidates.map((candidate) => [candidate.candidate_key, candidate]));
  const findings: FleetGraphFindingDraft[] = [];
  for (const item of parsed.findings || []) {
    const candidateId = typeof item.candidate_id === 'string' ? item.candidate_id : '';
    const candidate = candidateByKey.get(candidateId) || candidateById.get(candidateId);
    if (!candidate) continue;

    const targetUserId = candidate.assignee_id || candidate.accountable_id || candidate.created_by || null;
    const findingType = candidate.candidate_type === 'stale_issue'
      ? 'stale_issue'
      : 'unowned_high_priority_issue';
    const defaultTitle = candidate.candidate_type === 'stale_issue'
      ? `Stale issue: ${candidate.title}`
      : `Unowned high-priority issue: ${candidate.title}`;
    const defaultSummary = candidate.candidate_type === 'stale_issue'
      ? `${candidate.title} has not changed recently.`
      : `${candidate.title} is high priority and has no assignee.`;
    const defaultRationale = candidate.candidate_type === 'stale_issue'
      ? 'The issue is in progress and has no recent update.'
      : 'High-priority active work should have a clear owner before it drifts.';
    const defaultRecommendation = candidate.candidate_type === 'stale_issue'
      ? 'Decide whether to unblock, reassign, or update the issue.'
      : 'Assign an owner, defer the issue, or explicitly accept the ownership gap.';

    findings.push({
      finding_type: findingType,
      severity: normalizeSeverity(item.severity),
      title: stringOrDefault(item.title, defaultTitle).slice(0, 200),
      summary: stringOrDefault(item.summary, defaultSummary),
      rationale: stringOrDefault(item.rationale, defaultRationale),
      recommendation: stringOrDefault(item.recommendation, defaultRecommendation),
      target_document_id: candidate.id,
      target_user_id: targetUserId,
      dedupe_key: candidate.candidate_key,
      evidence: {
        candidate_type: candidate.candidate_type,
        issue_id: candidate.id,
        ticket_number: candidate.ticket_number,
        state: candidate.state,
        priority: candidate.priority,
        assignee_name: candidate.assignee_name,
        project_id: candidate.project_id,
        project_title: candidate.project_title,
        accountable_name: candidate.accountable_name,
        created_by_name: candidate.created_by_name,
        updated_at: candidate.updated_at,
        hours_since_update: candidate.hours_since_update,
      },
      requires_human: true,
    });
  }

  return {
    findings,
    branch: findings.length > 0 ? 'proactive_findings_ready' : 'proactive_candidates_suppressed',
    tokenUsage: mergeUsage(state.tokenUsage, getUsage(response)),
  };
}

async function persistFindings(state: FleetGraphStateType) {
  const notifiedUsers = new Set<string>();

  for (const finding of state.findings) {
    const result = await pool.query(
      `INSERT INTO fleetgraph_findings (
         workspace_id, run_id, finding_type, severity, title, summary, rationale,
         recommendation, evidence, target_document_id, target_user_id,
         requires_human, dedupe_key, status, snoozed_until, last_detected_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'open', NULL, now())
       ON CONFLICT (workspace_id, dedupe_key) WHERE status = 'open'
       DO UPDATE SET
         run_id = EXCLUDED.run_id,
         severity = EXCLUDED.severity,
         title = EXCLUDED.title,
         summary = EXCLUDED.summary,
         rationale = EXCLUDED.rationale,
         recommendation = EXCLUDED.recommendation,
         evidence = EXCLUDED.evidence,
         target_user_id = EXCLUDED.target_user_id,
         snoozed_until = NULL,
         updated_at = now(),
         last_detected_at = now()
       RETURNING id, target_user_id`,
      [
        state.workspaceId,
        state.runId,
        finding.finding_type,
        finding.severity,
        finding.title,
        finding.summary,
        finding.rationale,
        finding.recommendation,
        JSON.stringify(finding.evidence),
        finding.target_document_id,
        finding.target_user_id,
        finding.requires_human,
        finding.dedupe_key,
      ]
    );

    const targetUserId = result.rows[0]?.target_user_id;
    if (targetUserId) {
      notifiedUsers.add(String(targetUserId));
    }
  }

  for (const userId of notifiedUsers) {
    broadcastToUser(userId, 'fleetgraph:updated', {
      runId: state.runId,
      findingCount: state.findings.length,
    });
  }

  return {
    branch: state.findings.length > 0 ? 'proactive_findings_persisted' : state.branch,
  };
}

async function answerOnDemand(state: FleetGraphStateType) {
  const model = createModel();
  const context = {
    workspace: state.workspace,
    current_view: state.context,
    user_question: state.userMessage,
  };

  const response = await model.invoke([
    {
      role: 'system',
      content: [
        'You are FleetGraph, a context-aware project intelligence agent embedded in Ship.',
        'Answer using only the provided Ship context. Be direct and cite the relevant issue, project, week, or person names.',
        'You may recommend actions, but you must not claim to have changed Ship data.',
        'Any action that edits, reassigns, resolves, or changes status must be returned as a proposed action with requires_confirmation true.',
        'Return only JSON.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `Context:\n${JSON.stringify(context, null, 2)}\n\nReturn JSON in this shape:\n{"answer":"response to show the user","proposed_actions":[{"label":"short action","description":"what would happen","requires_confirmation":true}]}`,
    },
  ], {
    tags: ['fleetgraph', 'on_demand'],
    metadata: {
      workspace_id: state.workspaceId,
      run_id: state.runId,
      context_document_id: state.contextDocumentId,
    },
  });

  const parsed = extractJsonObject<ChatAnswer>(messageContentToString(response.content));
  return {
    chatAnswer: {
      answer: stringOrDefault(parsed.answer, 'FleetGraph could not produce an answer.'),
      proposed_actions: Array.isArray(parsed.proposed_actions)
        ? parsed.proposed_actions.map((action) => ({
            label: stringOrDefault(action.label, 'Review action').slice(0, 80),
            description: stringOrDefault(action.description, ''),
            requires_confirmation: action.requires_confirmation !== false,
          }))
        : [],
    },
    branch: 'on_demand_answered',
    tokenUsage: mergeUsage(state.tokenUsage, getUsage(response)),
  };
}

async function completeRun(state: FleetGraphStateType) {
  const outputSummary = state.triggerType === 'on_demand'
    ? state.chatAnswer?.answer ?? 'No answer produced.'
    : `${state.findings.length} FleetGraph finding${state.findings.length === 1 ? '' : 's'} produced.`;

  await pool.query<never>(
    `UPDATE fleetgraph_runs
     SET status = 'completed',
         branch = $1,
         output_summary = $2,
         input_tokens = $3,
         output_tokens = $4,
         total_tokens = $5,
         completed_at = now()
     WHERE id = $6`,
    [
      state.branch,
      outputSummary,
      state.tokenUsage.input_tokens,
      state.tokenUsage.output_tokens,
      state.tokenUsage.total_tokens,
      state.runId,
    ]
  );

  return {};
}

const compiledFleetGraph = new StateGraph(FleetGraphState)
  .addNode('initializeRun', initializeRun)
  .addNode('fetchContext', fetchContext)
  .addNode('fetchProactiveCandidates', fetchProactiveCandidates)
  .addNode('reasonProactive', reasonProactive)
  .addNode('persistFindings', persistFindings)
  .addNode('answerOnDemand', answerOnDemand)
  .addNode('completeRun', completeRun)
  .addEdge(START, 'initializeRun')
  .addEdge('initializeRun', 'fetchContext')
  .addConditionalEdges('fetchContext', routeAfterContext)
  .addConditionalEdges('fetchProactiveCandidates', routeAfterCandidates)
  .addEdge('reasonProactive', 'persistFindings')
  .addEdge('persistFindings', 'completeRun')
  .addEdge('answerOnDemand', 'completeRun')
  .addEdge('completeRun', END)
  .compile();

export async function runFleetGraph(input: FleetGraphRunInput) {
  const runId = randomUUID();
  try {
    return await compiledFleetGraph.invoke({
      runId,
      workspaceId: input.workspaceId,
      triggerType: input.triggerType,
      triggerSource: input.triggerSource,
      actorUserId: input.actorUserId ?? null,
      contextDocumentId: input.contextDocumentId ?? null,
      userMessage: input.userMessage ?? null,
      workspace: null,
      context: null,
      candidates: [],
      findings: [],
      chatAnswer: null,
      branch: null,
      tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    }, {
      tags: ['fleetgraph', input.triggerType],
      metadata: {
        workspace_id: input.workspaceId,
        run_id: runId,
        trigger_source: input.triggerSource,
      },
      runName: `FleetGraph ${input.triggerType}`,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await pool.query<never>(
      `UPDATE fleetgraph_runs
       SET status = 'failed', error = $1, completed_at = now()
       WHERE id = $2`,
      [message, runId]
    ).catch(() => {});
    throw error;
  }
}

export async function runFleetGraphProactive(workspaceId: string, triggerSource = 'scheduler') {
  return runFleetGraph({
    workspaceId,
    triggerType: 'proactive',
    triggerSource,
  });
}

export async function runFleetGraphChat(params: {
  workspaceId: string;
  actorUserId: string;
  documentId: string;
  message: string;
}) {
  const result = await runFleetGraph({
    workspaceId: params.workspaceId,
    triggerType: 'on_demand',
    triggerSource: 'document_chat',
    actorUserId: params.actorUserId,
    contextDocumentId: params.documentId,
    userMessage: params.message,
  });

  return {
    run_id: result.runId,
    answer: result.chatAnswer?.answer ?? '',
    proposed_actions: result.chatAnswer?.proposed_actions ?? [],
    branch: result.branch,
    token_usage: result.tokenUsage,
  };
}

export async function getOpenFleetGraphFindingsForUser(workspaceId: string, userId: string) {
  const result = await pool.query(
    `SELECT
       f.id,
       f.finding_type,
       f.severity,
       f.title,
       f.summary,
       f.rationale,
       f.recommendation,
       f.target_document_id,
       f.target_user_id,
       f.requires_human,
       f.created_at,
       f.updated_at,
       f.last_detected_at,
       d.title AS target_title
     FROM fleetgraph_findings f
     LEFT JOIN documents d ON d.id = f.target_document_id
     WHERE f.workspace_id = $1
       AND f.status = 'open'
       AND (f.target_user_id = $2 OR f.target_user_id IS NULL)
       AND (f.snoozed_until IS NULL OR f.snoozed_until <= now())
     ORDER BY
       CASE f.severity
         WHEN 'critical' THEN 4
         WHEN 'high' THEN 3
         WHEN 'medium' THEN 2
         ELSE 1
       END DESC,
       f.updated_at DESC`,
    [workspaceId, userId]
  );

  return result.rows;
}

export async function getRecentFleetGraphRuns(workspaceId: string, limit = 10) {
  const result = await pool.query(
    `SELECT id, trigger_type, trigger_source, status, branch, model,
            output_summary, error, input_tokens, output_tokens, total_tokens,
            created_at, completed_at
     FROM fleetgraph_runs
     WHERE workspace_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [workspaceId, limit]
  );

  return result.rows;
}

async function getDocumentContext(workspaceId: string, documentId: string): Promise<DocumentContext> {
  const documentResult = await pool.query(
    `SELECT id, document_type, title, properties, content, updated_at
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       AND archived_at IS NULL
       AND deleted_at IS NULL`,
    [documentId, workspaceId]
  );

  if (documentResult.rows.length === 0) {
    throw new Error('Context document not found for FleetGraph chat.');
  }

  const doc = documentResult.rows[0];
  const associationsResult = await pool.query(
    `SELECT d.id, da.relationship_type AS type, d.title, d.document_type
     FROM document_associations da
     JOIN documents d ON d.id = da.related_id
     WHERE da.document_id = $1
       AND d.workspace_id = $2
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     UNION
     SELECT d.id, da.relationship_type AS type, d.title, d.document_type
     FROM document_associations da
     JOIN documents d ON d.id = da.document_id
     WHERE da.related_id = $1
       AND d.workspace_id = $2
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     LIMIT 30`,
    [documentId, workspaceId]
  );

  const relatedResult = await pool.query(
    `SELECT d.id, d.document_type, d.title, d.properties, d.updated_at
     FROM documents d
     WHERE d.workspace_id = $1
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
       AND (
         d.id IN (SELECT document_id FROM document_associations WHERE related_id = $2)
         OR d.id IN (SELECT related_id FROM document_associations WHERE document_id = $2)
         OR d.parent_id = $2
       )
     ORDER BY d.updated_at DESC
     LIMIT 25`,
    [workspaceId, documentId]
  );
  const propertyResolver = createPropertyResolver(workspaceId);
  const properties = await enrichPropertiesWithReferences(doc.properties || {}, propertyResolver);
  const relatedDocuments = await Promise.all(relatedResult.rows.map(async (row) => ({
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled',
    properties: await enrichPropertiesWithReferences(row.properties || {}, propertyResolver),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  })));

  return {
    id: String(doc.id),
    document_type: String(doc.document_type),
    title: doc.title || 'Untitled',
    properties,
    updated_at: doc.updated_at instanceof Date ? doc.updated_at.toISOString() : String(doc.updated_at),
    content_text: extractText(doc.content).slice(0, 8000),
    associations: associationsResult.rows.map((row) => ({
      id: String(row.id),
      type: String(row.type),
      title: row.title || 'Untitled',
      document_type: String(row.document_type),
    })),
    related_documents: relatedDocuments,
  };
}

function createPropertyResolver(workspaceId: string) {
  const cache = new Map<string, Promise<ResolvedReference | null>>();

  return async (id: string): Promise<ResolvedReference | null> => {
    if (!cache.has(id)) {
      cache.set(id, resolveReference(workspaceId, id));
    }
    return cache.get(id) ?? null;
  };
}

async function resolveReference(workspaceId: string, id: string): Promise<ResolvedReference | null> {
  const userResult = await pool.query(
    `SELECT name, email
     FROM users
     WHERE id = $1`,
    [id]
  );

  if (userResult.rows[0]) {
    return {
      name: String(userResult.rows[0].name),
      email: String(userResult.rows[0].email),
    };
  }

  const documentResult = await pool.query(
    `SELECT title, document_type, properties
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       AND archived_at IS NULL
       AND deleted_at IS NULL`,
    [id, workspaceId]
  );

  if (!documentResult.rows[0]) {
    return null;
  }

  const document = documentResult.rows[0];
  const properties = document.properties || {};
  const email = typeof properties.email === 'string' ? properties.email : undefined;
  return {
    name: document.title || 'Untitled',
    email,
    document_type: String(document.document_type),
  };
}

async function enrichPropertiesWithReferences(
  rawProperties: Record<string, unknown>,
  resolve: (id: string) => Promise<ResolvedReference | null>
): Promise<Record<string, unknown>> {
  const properties = { ...rawProperties };

  for (const [key, value] of Object.entries(rawProperties)) {
    if (!REFERENCE_PROPERTY_KEYS.has(key) || typeof value !== 'string' || !UUID_PATTERN.test(value)) {
      continue;
    }

    const resolved = await resolve(value);
    if (!resolved) continue;

    const base = key.endsWith('_id') ? key.slice(0, -3) : key;
    properties[`${base}_name`] = resolved.name;
    if (resolved.email) {
      properties[`${base}_email`] = resolved.email;
    }
    if (resolved.document_type) {
      properties[`${base}_document_type`] = resolved.document_type;
    }
  }

  return properties;
}

function normalizeSeverity(value: unknown): FleetGraphSeverity {
  if (value === 'critical' || value === 'high' || value === 'medium' || value === 'low') {
    return value;
  }
  return 'medium';
}

function stringOrDefault(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
