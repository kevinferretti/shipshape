import { randomUUID } from 'crypto';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import { ShipClient } from '@ship/sdk';
import { traceable } from 'langsmith/traceable';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';
import { extractText } from '../utils/document-content.js';
import {
  resolveFleetGraphRoles,
  type FleetGraphNotificationPolicy,
} from './fleetgraph-roles.js';
import {
  createFleetGraphActionProposal,
  type FleetGraphActionType,
} from './fleetgraph-actions.js';
import { resolveFleetGraphTraceUrl } from './fleetgraph-observability.js';
import {
  createFleetGraphPublicApiToken,
  FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
  getFleetGraphPublicApiBaseUrl,
} from './oauth-fleetgraph-agent.js';

export type FleetGraphTriggerType = 'proactive' | 'on_demand';
export type FleetGraphSeverity = 'low' | 'medium' | 'high' | 'critical';
export type FleetGraphUseCase =
  | 'stale_issue'
  | 'unowned_high_priority_issue'
  | 'weekly_plan_quality'
  | 'retro_evidence_check'
  | 'director_risk_summary'
  | 'contextual_chat';

interface FleetGraphRunInput {
  workspaceId: string;
  triggerType: FleetGraphTriggerType;
  triggerSource: string;
  actorUserId?: string | null;
  contextDocumentId?: string | null;
  userMessage?: string | null;
}

export interface WorkspaceSnapshot {
  id: string;
  name: string;
  sprint_start_date: string;
}

export interface DocumentContext {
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

export interface IssueRiskCandidate {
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
  proposed_actions?: Array<{
    action_type: FleetGraphActionType;
    target_document_id: string;
    target_user_id: string | null;
    payload: Record<string, unknown>;
    preconditions: Record<string, unknown>;
  }>;
}

interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

interface ChatAnswer {
  answer: string;
  proposed_actions: Array<{
    id?: string;
    action_type?: FleetGraphActionType;
    label: string;
    description: string;
    requires_confirmation: boolean;
    status?: string;
  }>;
}

interface ResolvedReference {
  name: string;
  email?: string;
  document_type?: string;
}

type FleetGraphReadOptions = {
  publicVisibleOnly?: boolean;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_PROPERTY_KEYS = new Set([
  'assignee_id',
  'owner_id',
  'accountable_id',
  'person_id',
  'user_id',
]);

const TOP_ISSUE_PRIORITIES = ['urgent', 'critical', 'high'];

const modelFindingSchema = z.object({
  candidate_id: z.string(),
  severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  title: z.string().optional(),
  summary: z.string().optional(),
  rationale: z.string().optional(),
  recommendation: z.string().optional(),
});

const proactiveResponseSchema = z.object({
  findings: z.array(modelFindingSchema).default([]),
});

const chatAnswerResponseSchema = z.object({
  answer: z.string().optional(),
  proposed_actions: z.array(z.object({
    label: z.string().optional(),
    description: z.string().optional(),
    requires_confirmation: z.boolean().optional(),
  })).default([]),
});

const FleetGraphState = Annotation.Root({
  runId: Annotation<string>(),
  workspaceId: Annotation<string>(),
  triggerType: Annotation<FleetGraphTriggerType>(),
  triggerSource: Annotation<string>(),
  actorUserId: Annotation<string | null>(),
  contextDocumentId: Annotation<string | null>(),
  userMessage: Annotation<string | null>(),
  useCase: Annotation<FleetGraphUseCase | null>(),
  workspace: Annotation<WorkspaceSnapshot | null>(),
  context: Annotation<DocumentContext | null>(),
  useCaseContext: Annotation<Record<string, unknown> | null>(),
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

function extractJsonObjectWithSchema<T>(raw: string, schema: z.ZodSchema<T>, label: string): T {
  const parsed = extractJsonObject<unknown>(raw);
  const result = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(`FleetGraph model response failed ${label} validation: ${result.error.message}`);
  }
  return result.data;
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
  const { workspace, context } = usePublicApiReadPath()
    ? await getFleetGraphAgentContextSnapshotViaPublicApi(state)
    : await getFleetGraphAgentContextSnapshot({
      workspaceId: state.workspaceId,
      documentId: state.contextDocumentId,
    });

  return {
    workspace,
    context,
    branch: state.triggerType === 'on_demand' ? 'on_demand_context_loaded' : 'proactive_context_loaded',
  };
}

function routeAfterContext(state: FleetGraphStateType): 'classifyOnDemandUseCase' | 'fetchProactiveCandidates' {
  return state.triggerType === 'on_demand' ? 'classifyOnDemandUseCase' : 'fetchProactiveCandidates';
}

async function classifyOnDemandUseCase(state: FleetGraphStateType) {
  const useCase = classifyFleetGraphUseCase(
    state.context?.document_type || '',
    state.userMessage || ''
  );

  return {
    useCase,
    branch: `on_demand_${useCase}_routed`,
  };
}

export function classifyFleetGraphUseCase(documentType: string, messageText: string): FleetGraphUseCase {
  const message = messageText.toLowerCase();

  let useCase: FleetGraphUseCase = 'contextual_chat';
  if (documentType === 'weekly_plan' || /\b(plan|scope|workload|deliverable|falsifiable)\b/.test(message)) {
    useCase = 'weekly_plan_quality';
  }
  if (documentType === 'weekly_retro' || /\b(retro|evidence|proof|delivered|coverage)\b/.test(message)) {
    useCase = 'retro_evidence_check';
  }
  if (
    documentType === 'project' ||
    documentType === 'program' ||
    /\b(director|executive|risk|portfolio|program|project summary|rollup)\b/.test(message)
  ) {
    useCase = 'director_risk_summary';
  }
  if (documentType === 'issue' && useCase !== 'director_risk_summary') {
    useCase = 'contextual_chat';
  }

  return useCase;
}

function routeAfterOnDemandClassification(
  state: FleetGraphStateType
): 'answerWeeklyPlanQuality' | 'answerRetroEvidence' | 'answerDirectorRisk' | 'answerGenericOnDemand' {
  switch (state.useCase) {
    case 'weekly_plan_quality':
      return 'answerWeeklyPlanQuality';
    case 'retro_evidence_check':
      return 'answerRetroEvidence';
    case 'director_risk_summary':
      return 'answerDirectorRisk';
    default:
      return 'answerGenericOnDemand';
  }
}

async function fetchProactiveCandidates(state: FleetGraphStateType) {
  if (usePublicApiReadPath()) {
    const candidates = await getFleetGraphProactiveCandidatesViaPublicApi(state);
    return {
      candidates,
      branch: candidates.length > 0 ? 'proactive_candidates_found' : 'proactive_no_candidates',
    };
  }

  const candidates = await getFleetGraphProactiveCandidates(state.workspaceId);
  return {
    candidates,
    branch: candidates.length > 0 ? 'proactive_candidates_found' : 'proactive_no_candidates',
  };
}

export async function getFleetGraphAgentContextSnapshot(params: {
  workspaceId: string;
  documentId?: string | null;
  publicVisibleOnly?: boolean;
}): Promise<{
  workspace: WorkspaceSnapshot;
  context: DocumentContext | null;
}> {
  const workspaceResult = await pool.query(
    `SELECT id, name, sprint_start_date::text
     FROM workspaces
     WHERE id = $1 AND archived_at IS NULL`,
    [params.workspaceId]
  );

  if (workspaceResult.rows.length === 0) {
    throw new Error('Workspace not found for FleetGraph run.');
  }

  return {
    workspace: workspaceResult.rows[0] as WorkspaceSnapshot,
    context: params.documentId
      ? await getDocumentContext(params.workspaceId, params.documentId, {
          publicVisibleOnly: params.publicVisibleOnly ?? false,
        })
      : null,
  };
}

export async function getFleetGraphProactiveCandidates(
  workspaceId: string,
  options: { publicVisibleOnly?: boolean } = {}
): Promise<IssueRiskCandidate[]> {
  const publicDocumentFilter = options.publicVisibleOnly ? "AND i.visibility = 'workspace'" : '';
  const publicProjectJoinFilter = options.publicVisibleOnly ? "AND p.visibility = 'workspace'" : '';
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
     LEFT JOIN documents p ON p.id = ip.project_id AND p.document_type = 'project' ${publicProjectJoinFilter}
     LEFT JOIN users accountable ON accountable.id::text = p.properties->>'accountable_id'
     LEFT JOIN users creator ON creator.id = i.created_by
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       ${publicDocumentFilter}
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND COALESCE(i.properties->>'state', '') = 'in_progress'
       AND NOT (
         COALESCE(i.properties->>'priority', '') IN ('urgent', 'critical', 'high')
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
    [workspaceId, staleHours]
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
     LEFT JOIN documents p ON p.id = ip.project_id AND p.document_type = 'project' ${publicProjectJoinFilter}
     LEFT JOIN users accountable ON accountable.id::text = p.properties->>'accountable_id'
     LEFT JOIN users creator ON creator.id = i.created_by
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       ${publicDocumentFilter}
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND COALESCE(i.properties->>'state', '') NOT IN ('done', 'cancelled')
       AND COALESCE(i.properties->>'priority', '') IN ('urgent', 'critical', 'high')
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
    [workspaceId]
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

  return candidates;
}

async function getFleetGraphAgentContextSnapshotViaPublicApi(
  state: FleetGraphStateType
): Promise<{
  workspace: WorkspaceSnapshot;
  context: DocumentContext | null;
}> {
  const ship = await createFleetGraphPublicApiClient({
    workspaceId: state.workspaceId,
    actorUserId: state.actorUserId,
    scopes: fleetGraphReadScopes(),
  });

  return ship.agent.getFleetGraphContext({ document_id: state.contextDocumentId });
}

async function getFleetGraphProactiveCandidatesViaPublicApi(
  state: FleetGraphStateType
): Promise<IssueRiskCandidate[]> {
  const ship = await createFleetGraphPublicApiClient({
    workspaceId: state.workspaceId,
    actorUserId: state.actorUserId,
    scopes: fleetGraphReadScopes(),
  });

  const response = await ship.agent.listFleetGraphProactiveCandidates();
  return response.data;
}

async function getFleetGraphAgentUseCaseContextViaPublicApi(
  state: FleetGraphStateType
): Promise<Record<string, unknown>> {
  if (!state.contextDocumentId) {
    return {
      workspace: state.workspace,
      use_case: state.useCase,
      current_view: null,
      user_question: state.userMessage,
    };
  }
  if (
    state.useCase !== 'weekly_plan_quality'
    && state.useCase !== 'retro_evidence_check'
    && state.useCase !== 'director_risk_summary'
  ) {
    throw new Error(`Unsupported FleetGraph public API use-case context: ${state.useCase ?? 'unknown'}`);
  }

  const ship = await createFleetGraphPublicApiClient({
    workspaceId: state.workspaceId,
    actorUserId: state.actorUserId,
    scopes: fleetGraphReadScopes(),
  });

  const response = await ship.agent.getFleetGraphUseCaseContext({
    document_id: state.contextDocumentId,
    use_case: state.useCase,
    user_message: state.userMessage,
  });
  return response.context;
}

async function createFleetGraphPublicApiClient(params: {
  workspaceId: string;
  actorUserId?: string | null;
  scopes: string[];
}): Promise<ShipClient> {
  const userId = params.actorUserId ?? await resolveFleetGraphPublicApiUserId(params.workspaceId);
  if (!userId) {
    throw new Error('FleetGraph public API path requires a workspace user for OAuth attribution.');
  }

  const baseUrl = getFleetGraphPublicApiBaseUrl();
  const token = await createFleetGraphPublicApiToken({
    workspaceId: params.workspaceId,
    userId,
    scopes: params.scopes,
  });

  return new ShipClient({
    baseUrl,
    token,
  });
}

async function resolveFleetGraphPublicApiUserId(workspaceId: string): Promise<string | null> {
  const result = await pool.query(
    `SELECT user_id
     FROM workspace_memberships
     WHERE workspace_id = $1
     ORDER BY CASE role WHEN 'admin' THEN 0 ELSE 1 END, created_at ASC
     LIMIT 1`,
    [workspaceId]
  );

  return result.rows[0]?.user_id ? String(result.rows[0].user_id) : null;
}

function fleetGraphReadScopes(): string[] {
  return FLEETGRAPH_AGENT_PUBLIC_API_SCOPES.filter((scope) => scope.endsWith(':read'));
}

function usePublicApiReadPath(): boolean {
  return !useLegacyDirectReadPath();
}

function useLegacyDirectReadPath(): boolean {
  if (process.env.FLEETGRAPH_LEGACY_DIRECT_READS_ENABLED !== 'true') {
    return false;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FleetGraph legacy direct read path is not allowed in production.');
  }
  return true;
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

  const parsed = extractJsonObjectWithSchema(
    messageContentToString(response.content),
    proactiveResponseSchema,
    'proactive findings'
  );

  const candidateById = new Map(state.candidates.map((candidate) => [candidate.id, candidate]));
  const candidateByKey = new Map(state.candidates.map((candidate) => [candidate.candidate_key, candidate]));
  const findings: FleetGraphFindingDraft[] = [];
  for (const item of parsed.findings ?? []) {
    const candidateId = item.candidate_id;
    const candidate = candidateByKey.get(candidateId) || candidateById.get(candidateId);
    if (!candidate) continue;

    const findingType = candidate.candidate_type === 'stale_issue'
      ? 'stale_issue'
      : 'unowned_high_priority_issue';
    const roleResolution = await resolveFleetGraphRoles(state.workspaceId, {
      policy: findingType as FleetGraphNotificationPolicy,
      issue: {
        assigneeUserId: candidate.assignee_id,
        creatorUserId: candidate.created_by,
      },
      projectId: candidate.project_id,
      documentIds: [candidate.project_id].filter((id): id is string => Boolean(id)),
    });
    const targetUserId = roleResolution.targetUserId;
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
        role_resolution: roleResolution.evidence,
      },
      requires_human: true,
      proposed_actions: buildFindingProposedActions({
        candidate,
        findingType,
        targetUserId,
        roleResolution,
      }),
    });
  }

  return {
    findings,
    branch: findings.length > 0 ? 'proactive_findings_ready' : 'proactive_candidates_suppressed',
    tokenUsage: mergeUsage(state.tokenUsage, getUsage(response)),
  };
}

function buildFindingProposedActions(params: {
  candidate: IssueRiskCandidate;
  findingType: string;
  targetUserId: string | null;
  roleResolution: Awaited<ReturnType<typeof resolveFleetGraphRoles>>;
}): FleetGraphFindingDraft['proposed_actions'] {
  if (params.findingType !== 'unowned_high_priority_issue' || !params.targetUserId) {
    return [];
  }

  const assignee = params.roleResolution.candidates.find((candidate) => candidate.userId === params.targetUserId);
  return [{
    action_type: 'assign_issue',
    target_document_id: params.candidate.id,
    target_user_id: params.targetUserId,
    payload: {
      assignee_id: params.targetUserId,
      assignee_name: assignee?.name ?? null,
      candidate_assignees: params.roleResolution.candidates.map((candidate) => ({
        user_id: candidate.userId,
        name: candidate.name,
        email: candidate.email,
        sources: candidate.sources,
      })),
      label: `Assign to ${assignee?.name || 'resolved owner'}`,
      description: `Assign ${params.candidate.title} before high-priority work drifts.`,
    },
    preconditions: {
      issue_id: params.candidate.id,
      expected_unassigned: true,
      priority_at_detection: params.candidate.priority,
      state_at_detection: params.candidate.state,
    },
  }];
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

    const findingId = result.rows[0]?.id ? String(result.rows[0].id) : null;
    if (findingId && finding.proposed_actions?.length) {
      for (const action of finding.proposed_actions) {
        await createFleetGraphActionProposal({
          workspaceId: state.workspaceId,
          runId: state.runId,
          findingId,
          actionType: action.action_type,
          targetDocumentId: action.target_document_id,
          targetUserId: action.target_user_id,
          payload: action.payload,
          preconditions: action.preconditions,
        });
      }
    }
  }

  for (const userId of notifiedUsers) {
    broadcastToUser(userId, 'fleetgraph:updated', {
      runId: state.runId,
      findingCount: state.findings.length,
    });
  }

  return {
    branch: getPersistedFindingsBranch(state.findings, state.branch),
  };
}

function getPersistedFindingsBranch(findings: FleetGraphFindingDraft[], fallback: string | null): string | null {
  if (findings.length === 0) return fallback;
  const types = new Set(findings.map((finding) => finding.finding_type));
  if (types.size === 1 && types.has('stale_issue')) {
    return 'proactive_stale_issue_findings_persisted';
  }
  if (types.size === 1 && types.has('unowned_high_priority_issue')) {
    return 'proactive_unowned_issue_findings_persisted';
  }
  return 'proactive_issue_risk_findings_persisted';
}

async function answerGenericOnDemand(state: FleetGraphStateType) {
  const context = {
    workspace: state.workspace,
    current_view: state.context,
    user_question: state.userMessage,
  };

  const result = await invokeChatAnswerModel({
    state,
    useCase: 'contextual_chat',
    branch: 'on_demand_contextual_chat_answered',
    tags: ['fleetgraph', 'on_demand', 'contextual_chat'],
    systemInstructions: [
      'You are FleetGraph, a context-aware project intelligence agent embedded in Ship.',
      'Answer using only the provided Ship context. Be direct and cite the relevant issue, project, week, or person names.',
      'You may recommend actions, but you must not claim to have changed Ship data.',
      'Any action that edits, reassigns, resolves, or changes status must be returned as a proposed action with requires_confirmation true.',
    ],
    context,
  });

  const executableAction = await maybeCreateOnDemandAssignIssueProposal(state, result.chatAnswer);
  if (executableAction) {
    result.chatAnswer.proposed_actions = [
      executableAction,
      ...result.chatAnswer.proposed_actions,
    ];
  }

  return result;
}

async function answerWeeklyPlanQuality(state: FleetGraphStateType) {
  const context = usePublicApiReadPath()
    ? await getFleetGraphAgentUseCaseContextViaPublicApi(state)
    : await getWeeklyPlanQualityContext(state);
  return invokeChatAnswerModel({
    state,
    useCase: 'weekly_plan_quality',
    branch: 'on_demand_weekly_plan_quality_answered',
    tags: ['fleetgraph', 'on_demand', 'weekly_plan_quality'],
    systemInstructions: [
      'You are FleetGraph analyzing weekly plan quality inside Ship.',
      'Focus on whether planned work is verifiable, scoped for the week, connected to assigned project work, and clear enough for review.',
      'Call out missing owners, vague deliverables, overload, missing project context, and plan items that cannot be checked later.',
      'Do not mutate Ship data. State-changing recommendations must be proposed actions with requires_confirmation true.',
    ],
    context,
  });
}

async function answerRetroEvidence(state: FleetGraphStateType) {
  const context = usePublicApiReadPath()
    ? await getFleetGraphAgentUseCaseContextViaPublicApi(state)
    : await getRetroEvidenceContext(state);
  return invokeChatAnswerModel({
    state,
    useCase: 'retro_evidence_check',
    branch: 'on_demand_retro_evidence_answered',
    tags: ['fleetgraph', 'on_demand', 'retro_evidence_check'],
    systemInstructions: [
      'You are FleetGraph checking a weekly retro against the plan and Ship evidence.',
      'Focus on whether each planned item is addressed, whether completion evidence is present, and whether gaps have clear explanations.',
      'Cite the plan, retro, issues, standups, and related documents from the provided context.',
      'Do not mutate Ship data. State-changing recommendations must be proposed actions with requires_confirmation true.',
    ],
    context,
  });
}

async function answerDirectorRisk(state: FleetGraphStateType) {
  const context = usePublicApiReadPath()
    ? await getFleetGraphAgentUseCaseContextViaPublicApi(state)
    : await getDirectorRiskContext(state);
  return invokeChatAnswerModel({
    state,
    useCase: 'director_risk_summary',
    branch: 'on_demand_director_risk_answered',
    tags: ['fleetgraph', 'on_demand', 'director_risk_summary'],
    systemInstructions: [
      'You are FleetGraph preparing a director-level project or program risk summary.',
      'Prioritize stale work, unowned high-priority work, overdue plans or retros, confidence changes, approvals, and cross-project dependencies.',
      'Summarize the key risks, why they matter, and the next human decision with named owners when the context supports it.',
      'Do not mutate Ship data. State-changing recommendations must be proposed actions with requires_confirmation true.',
    ],
    context,
  });
}

async function invokeChatAnswerModel(params: {
  state: FleetGraphStateType;
  useCase: FleetGraphUseCase;
  branch: string;
  tags: string[];
  systemInstructions: string[];
  context: Record<string, unknown>;
}) {
  const model = createModel();
  const response = await model.invoke([
    {
      role: 'system',
      content: [
        ...params.systemInstructions,
        'Return only JSON.',
      ].join(' '),
    },
    {
      role: 'user',
      content: `Context:\n${JSON.stringify(params.context, null, 2)}\n\nReturn JSON in this shape:\n{"answer":"response to show the user","proposed_actions":[{"label":"short action","description":"what would happen","requires_confirmation":true}]}`,
    },
  ], {
    tags: params.tags,
    metadata: {
      workspace_id: params.state.workspaceId,
      run_id: params.state.runId,
      context_document_id: params.state.contextDocumentId,
      use_case: params.useCase,
    },
  });

  const parsed = extractJsonObjectWithSchema(
    messageContentToString(response.content),
    chatAnswerResponseSchema,
    `${params.useCase} chat answer`
  );

  return {
    chatAnswer: normalizeChatAnswer(parsed),
    useCase: params.useCase,
    useCaseContext: params.context,
    branch: params.branch,
    tokenUsage: mergeUsage(params.state.tokenUsage, getUsage(response)),
  };
}

function normalizeChatAnswer(parsed: {
  answer?: string;
  proposed_actions?: Array<{
    label?: string;
    description?: string;
    requires_confirmation?: boolean;
  }>;
}): ChatAnswer {
  return {
    answer: stringOrDefault(parsed.answer, 'FleetGraph could not produce an answer.'),
    proposed_actions: (parsed.proposed_actions ?? []).map((action) => ({
      label: stringOrDefault(action.label, 'Review action').slice(0, 80),
      description: stringOrDefault(action.description, ''),
      requires_confirmation: action.requires_confirmation !== false,
    })),
  };
}

async function maybeCreateOnDemandAssignIssueProposal(
  state: FleetGraphStateType,
  chatAnswer: ChatAnswer
): Promise<ChatAnswer['proposed_actions'][number] | null> {
  if (state.context?.document_type !== 'issue') return null;
  const properties = state.context.properties || {};
  const priority = typeof properties.priority === 'string' ? properties.priority : '';
  const assigneeId = typeof properties.assignee_id === 'string' ? properties.assignee_id : '';
  if (!TOP_ISSUE_PRIORITIES.includes(priority) || assigneeId) return null;

  const asksForAction = /\b(assign|owner|ownership|approve|take action|fix)\b/i.test(state.userMessage || '');
  const modelSuggestedAction = chatAnswer.proposed_actions.some((action) => action.requires_confirmation);
  if (!asksForAction && !modelSuggestedAction) return null;

  const project = state.context.associations.find((association) =>
    association.type === 'project' && association.document_type === 'project'
  );
  const roleResolution = await resolveFleetGraphRoles(state.workspaceId, {
    policy: 'unowned_high_priority_issue',
    issue: {
      creatorUserId: null,
      assigneeUserId: null,
    },
    projectId: project?.id ?? null,
    documentIds: project?.id ? [project.id] : [],
  });

  if (!roleResolution.targetUserId) return null;
  const assignee = roleResolution.candidates.find((candidate) => candidate.userId === roleResolution.targetUserId);
  const proposal = await createFleetGraphActionProposal({
    workspaceId: state.workspaceId,
    runId: state.runId,
    findingId: null,
    actionType: 'assign_issue',
    targetDocumentId: state.context.id,
    targetUserId: roleResolution.targetUserId,
    payload: {
      assignee_id: roleResolution.targetUserId,
      assignee_name: assignee?.name ?? null,
      candidate_assignees: roleResolution.candidates.map((candidate) => ({
        user_id: candidate.userId,
        name: candidate.name,
        email: candidate.email,
        sources: candidate.sources,
      })),
      label: `Assign to ${assignee?.name || 'resolved owner'}`,
      description: `Assign ${state.context.title} before high-priority work drifts.`,
    },
    preconditions: {
      issue_id: state.context.id,
      expected_unassigned: true,
      priority_at_detection: priority,
      state_at_detection: properties.state || null,
      role_resolution: roleResolution.evidence,
    },
  });

  return {
    id: proposal.id,
    action_type: proposal.action_type,
    label: `Assign to ${assignee?.name || 'resolved owner'}`,
    description: `Requires approval. FleetGraph will set the issue assignee after confirmation.`,
    requires_confirmation: true,
    status: proposal.status,
  };
}

async function getWeeklyPlanQualityContext(
  state: FleetGraphStateType,
  options: FleetGraphReadOptions = {}
): Promise<Record<string, unknown>> {
  const current = state.context;
  const props = current?.properties || {};
  const personId = stringUuid(props.person_id);
  const projectId = stringUuid(props.project_id) || associatedDocumentId(current, 'project');
  const weekNumber = numberFromUnknown(props.week_number);
  const person = personId ? await getDocumentSummary(state.workspaceId, personId, options) : null;
  const project = projectId ? await getDocumentSummary(state.workspaceId, projectId, options) : null;
  const personUserId = stringUuid(person?.properties?.user_id);

  const [issues, standups, retro] = await Promise.all([
    getProjectIssuesForContext(state.workspaceId, projectId, weekNumber, options),
    getRecentStandupsForUser(state.workspaceId, personUserId, options),
    getWeeklyDocumentPeer(state.workspaceId, 'weekly_retro', personId, projectId, weekNumber, options),
  ]);

  return {
    workspace: state.workspace,
    use_case: 'weekly_plan_quality',
    current_plan: current,
    person,
    project,
    allocated_or_related_issues: issues,
    recent_standups: standups,
    matching_retro: retro,
    user_question: state.userMessage,
  };
}

async function getRetroEvidenceContext(
  state: FleetGraphStateType,
  options: FleetGraphReadOptions = {}
): Promise<Record<string, unknown>> {
  const current = state.context;
  const props = current?.properties || {};
  const personId = stringUuid(props.person_id);
  const projectId = stringUuid(props.project_id) || associatedDocumentId(current, 'project');
  const weekNumber = numberFromUnknown(props.week_number);
  const person = personId ? await getDocumentSummary(state.workspaceId, personId, options) : null;
  const project = projectId ? await getDocumentSummary(state.workspaceId, projectId, options) : null;
  const personUserId = stringUuid(person?.properties?.user_id);

  const [plan, issues, standups] = await Promise.all([
    getWeeklyDocumentPeer(state.workspaceId, 'weekly_plan', personId, projectId, weekNumber, options),
    getProjectIssuesForContext(state.workspaceId, projectId, weekNumber, options),
    getRecentStandupsForUser(state.workspaceId, personUserId, options),
  ]);

  return {
    workspace: state.workspace,
    use_case: 'retro_evidence_check',
    current_retro: current,
    matching_plan: plan,
    person,
    project,
    allocated_or_related_issues: issues,
    recent_standups: standups,
    user_question: state.userMessage,
  };
}

async function getDirectorRiskContext(
  state: FleetGraphStateType,
  options: FleetGraphReadOptions = {}
): Promise<Record<string, unknown>> {
  const current = state.context;
  const projectIds = await getDirectorProjectIds(state.workspaceId, current, options);
  const [projects, issues, weeklyDocs] = await Promise.all([
    getDocumentSummaries(state.workspaceId, projectIds, options),
    getDirectorIssueSignals(state.workspaceId, projectIds, options),
    getDirectorWeeklySignals(state.workspaceId, projectIds, options),
  ]);

  const roleResolution = await resolveFleetGraphRoles(state.workspaceId, {
    policy: 'director_risk_summary',
    projectId: current?.document_type === 'project' ? current.id : null,
    programId: current?.document_type === 'program' ? current.id : null,
    documentIds: [current?.id, ...projectIds].filter((id): id is string => Boolean(id)),
  });

  return {
    workspace: state.workspace,
    use_case: 'director_risk_summary',
    current_view: current,
    projects,
    issue_signals: issues,
    weekly_signals: weeklyDocs,
    role_resolution: roleResolution.evidence,
    user_question: state.userMessage,
  };
}

export async function getFleetGraphAgentUseCaseContext(params: {
  workspaceId: string;
  documentId: string;
  useCase: Extract<FleetGraphUseCase, 'weekly_plan_quality' | 'retro_evidence_check' | 'director_risk_summary'>;
  userMessage?: string | null;
  publicVisibleOnly?: boolean;
}): Promise<Record<string, unknown>> {
  const { workspace, context } = await getFleetGraphAgentContextSnapshot({
    workspaceId: params.workspaceId,
    documentId: params.documentId,
    publicVisibleOnly: params.publicVisibleOnly ?? false,
  });
  const state = {
    runId: 'public-api-read-context',
    workspaceId: params.workspaceId,
    triggerType: 'on_demand' as const,
    triggerSource: 'public_api',
    actorUserId: null,
    contextDocumentId: params.documentId,
    userMessage: params.userMessage ?? null,
    useCase: params.useCase,
    workspace,
    context,
    useCaseContext: null,
    candidates: [],
    findings: [],
    chatAnswer: null,
    branch: null,
    tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };

  switch (params.useCase) {
    case 'weekly_plan_quality':
      return getWeeklyPlanQualityContext(state, { publicVisibleOnly: params.publicVisibleOnly ?? false });
    case 'retro_evidence_check':
      return getRetroEvidenceContext(state, { publicVisibleOnly: params.publicVisibleOnly ?? false });
    case 'director_risk_summary':
      return getDirectorRiskContext(state, { publicVisibleOnly: params.publicVisibleOnly ?? false });
  }
}

async function getDocumentSummary(workspaceId: string, documentId: string, options: FleetGraphReadOptions = {}) {
  const publicDocumentFilter = options.publicVisibleOnly ? "AND visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT id, document_type, title, properties, content, updated_at
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       ${publicDocumentFilter}
       AND archived_at IS NULL
       AND deleted_at IS NULL`,
    [documentId, workspaceId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled',
    properties: row.properties || {},
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    content_text: extractText(row.content).slice(0, 5000),
  };
}

async function getDocumentSummaries(workspaceId: string, documentIds: string[], options: FleetGraphReadOptions = {}) {
  if (documentIds.length === 0) return [];
  const publicDocumentFilter = options.publicVisibleOnly ? "AND visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT id, document_type, title, properties, updated_at
     FROM documents
     WHERE workspace_id = $1
       AND id = ANY($2::uuid[])
       ${publicDocumentFilter}
       AND archived_at IS NULL
       AND deleted_at IS NULL
     ORDER BY title ASC`,
    [workspaceId, documentIds]
  );
  return result.rows.map((row) => ({
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled',
    properties: row.properties || {},
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }));
}

async function getWeeklyDocumentPeer(
  workspaceId: string,
  documentType: 'weekly_plan' | 'weekly_retro',
  personId: string | null,
  projectId: string | null,
  weekNumber: number | null,
  options: FleetGraphReadOptions = {}
) {
  if (!personId || weekNumber == null) return null;
  const publicDocumentFilter = options.publicVisibleOnly ? "AND visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT id, document_type, title, properties, content, updated_at
     FROM documents
     WHERE workspace_id = $1
       AND document_type = $2
       ${publicDocumentFilter}
       AND properties->>'person_id' = $3
       AND (properties->>'week_number')::int = $4
       AND ($5::uuid IS NULL OR properties->>'project_id' = $5::text)
       AND archived_at IS NULL
       AND deleted_at IS NULL
     ORDER BY updated_at DESC
     LIMIT 1`,
    [workspaceId, documentType, personId, weekNumber, projectId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled',
    properties: row.properties || {},
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    content_text: extractText(row.content).slice(0, 5000),
  };
}

async function getProjectIssuesForContext(
  workspaceId: string,
  projectId: string | null,
  weekNumber: number | null,
  options: FleetGraphReadOptions = {}
) {
  const publicIssueFilter = options.publicVisibleOnly ? "AND i.visibility = 'workspace'" : '';
  const publicSprintJoinFilter = options.publicVisibleOnly ? "AND sprint.visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT
       i.id,
       i.title,
       i.ticket_number,
       i.properties->>'state' AS state,
       i.properties->>'priority' AS priority,
       assignee.name AS assignee_name,
       sprint.title AS sprint_title,
       sprint.properties->>'sprint_number' AS sprint_number,
       i.updated_at
     FROM documents i
     LEFT JOIN users assignee ON assignee.id::text = i.properties->>'assignee_id'
     LEFT JOIN document_associations project_da
       ON project_da.document_id = i.id
       AND project_da.relationship_type = 'project'
     LEFT JOIN document_associations sprint_da
       ON sprint_da.document_id = i.id
       AND sprint_da.relationship_type = 'sprint'
     LEFT JOIN documents sprint
       ON sprint.id = sprint_da.related_id
       AND sprint.document_type = 'sprint'
       ${publicSprintJoinFilter}
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       ${publicIssueFilter}
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND ($2::uuid IS NULL OR project_da.related_id = $2::uuid)
       AND ($3::int IS NULL OR (sprint.properties->>'sprint_number')::int = $3)
     ORDER BY
       CASE i.properties->>'priority'
         WHEN 'urgent' THEN 1
         WHEN 'critical' THEN 1
         WHEN 'high' THEN 2
         WHEN 'medium' THEN 3
         ELSE 4
       END,
       i.updated_at DESC
     LIMIT 25`,
    [workspaceId, projectId, weekNumber]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    title: row.title || 'Untitled issue',
    ticket_number: row.ticket_number ?? null,
    state: row.state || 'backlog',
    priority: row.priority || null,
    assignee_name: row.assignee_name || null,
    sprint_title: row.sprint_title || null,
    sprint_number: row.sprint_number ? Number(row.sprint_number) : null,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }));
}

async function getRecentStandupsForUser(
  workspaceId: string,
  userId: string | null,
  options: FleetGraphReadOptions = {}
) {
  if (!userId) return [];
  const publicDocumentFilter = options.publicVisibleOnly ? "AND visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT id, title, content, created_at, updated_at
     FROM documents
     WHERE workspace_id = $1
       AND document_type = 'standup'
       ${publicDocumentFilter}
       AND created_by = $2
       AND archived_at IS NULL
       AND deleted_at IS NULL
     ORDER BY created_at DESC
     LIMIT 10`,
    [workspaceId, userId]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    title: row.title || 'Standup',
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    content_text: extractText(row.content).slice(0, 2500),
  }));
}

async function getDirectorProjectIds(
  workspaceId: string,
  current: DocumentContext | null,
  options: FleetGraphReadOptions = {}
): Promise<string[]> {
  if (!current) return [];
  if (current.document_type === 'project') return [current.id];
  if (current.document_type !== 'program') return [];

  const publicDocumentFilter = options.publicVisibleOnly ? "AND d.visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT d.id
     FROM documents d
     JOIN document_associations da
       ON da.document_id = d.id
       AND da.relationship_type = 'program'
     WHERE d.workspace_id = $1
       AND d.document_type = 'project'
       AND da.related_id = $2
       ${publicDocumentFilter}
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     ORDER BY d.title ASC
     LIMIT 50`,
    [workspaceId, current.id]
  );

  return result.rows.map((row) => String(row.id));
}

async function getDirectorIssueSignals(workspaceId: string, projectIds: string[], options: FleetGraphReadOptions = {}) {
  if (projectIds.length === 0) return [];
  const publicIssueFilter = options.publicVisibleOnly ? "AND i.visibility = 'workspace'" : '';
  const publicProjectFilter = options.publicVisibleOnly ? "AND project.visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT
       i.id,
       i.title,
       i.ticket_number,
       i.properties->>'state' AS state,
       i.properties->>'priority' AS priority,
       NULLIF(i.properties->>'assignee_id', '') AS assignee_id,
       assignee.name AS assignee_name,
       project.title AS project_title,
       EXTRACT(EPOCH FROM (now() - i.updated_at)) / 3600 AS hours_since_update,
       i.updated_at
     FROM documents i
     JOIN document_associations project_da
       ON project_da.document_id = i.id
       AND project_da.relationship_type = 'project'
       AND project_da.related_id = ANY($2::uuid[])
     JOIN documents project ON project.id = project_da.related_id
       AND project.workspace_id = $1
       AND project.document_type = 'project'
       AND project.archived_at IS NULL
       AND project.deleted_at IS NULL
       ${publicProjectFilter}
     LEFT JOIN users assignee ON assignee.id::text = i.properties->>'assignee_id'
     WHERE i.workspace_id = $1
       AND i.document_type = 'issue'
       ${publicIssueFilter}
       AND i.archived_at IS NULL
       AND i.deleted_at IS NULL
       AND COALESCE(i.properties->>'state', '') NOT IN ('done', 'cancelled')
     ORDER BY
       (NULLIF(i.properties->>'assignee_id', '') IS NULL) DESC,
       CASE i.properties->>'priority'
         WHEN 'urgent' THEN 1
         WHEN 'critical' THEN 1
         WHEN 'high' THEN 2
         WHEN 'medium' THEN 3
         ELSE 4
       END,
       i.updated_at ASC
     LIMIT 40`,
    [workspaceId, projectIds]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    title: row.title || 'Untitled issue',
    ticket_number: row.ticket_number ?? null,
    state: row.state || 'backlog',
    priority: row.priority || null,
    assignee_id: row.assignee_id || null,
    assignee_name: row.assignee_name || null,
    project_title: row.project_title || null,
    hours_since_update: Math.round(Number(row.hours_since_update || 0)),
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }));
}

async function getDirectorWeeklySignals(workspaceId: string, projectIds: string[], options: FleetGraphReadOptions = {}) {
  if (projectIds.length === 0) return [];
  const publicWeeklyFilter = options.publicVisibleOnly ? "AND d.visibility = 'workspace'" : '';
  const publicProjectJoinFilter = options.publicVisibleOnly ? "AND project.visibility = 'workspace'" : '';
  const result = await pool.query(
    `SELECT
       d.id,
       d.document_type,
       d.title,
       d.properties->>'project_id' AS project_id,
       d.properties->>'person_id' AS person_id,
       d.properties->>'week_number' AS week_number,
       d.updated_at,
       person.title AS person_name,
       project.title AS project_title
     FROM documents d
     LEFT JOIN documents person ON person.id::text = d.properties->>'person_id'
     LEFT JOIN documents project ON project.id::text = d.properties->>'project_id'
       ${publicProjectJoinFilter}
     WHERE d.workspace_id = $1
       AND d.document_type IN ('weekly_plan', 'weekly_retro')
       ${publicWeeklyFilter}
       AND d.properties->>'project_id' = ANY($2::text[])
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     ORDER BY (d.properties->>'week_number')::int DESC, d.updated_at DESC
     LIMIT 50`,
    [workspaceId, projectIds]
  );

  return result.rows.map((row) => ({
    id: String(row.id),
    document_type: String(row.document_type),
    title: row.title || 'Untitled weekly document',
    project_id: row.project_id || null,
    project_title: row.project_title || null,
    person_id: row.person_id || null,
    person_name: row.person_name || null,
    week_number: row.week_number ? Number(row.week_number) : null,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
  }));
}

function associatedDocumentId(context: DocumentContext | null, relationshipType: string): string | null {
  return context?.associations.find((association) => association.type === relationshipType)?.id ?? null;
}

function stringUuid(value: unknown): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null;
}

function numberFromUnknown(value: unknown): number | null {
  if (value == null || value === '') return null;
  const numberValue = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numberValue) ? numberValue : null;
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
  .addNode('classifyOnDemandUseCase', classifyOnDemandUseCase)
  .addNode('fetchProactiveCandidates', fetchProactiveCandidates)
  .addNode('reasonProactive', reasonProactive)
  .addNode('persistFindings', persistFindings)
  .addNode('answerGenericOnDemand', answerGenericOnDemand)
  .addNode('answerWeeklyPlanQuality', answerWeeklyPlanQuality)
  .addNode('answerRetroEvidence', answerRetroEvidence)
  .addNode('answerDirectorRisk', answerDirectorRisk)
  .addNode('completeRun', completeRun)
  .addEdge(START, 'initializeRun')
  .addEdge('initializeRun', 'fetchContext')
  .addConditionalEdges('fetchContext', routeAfterContext)
  .addConditionalEdges('classifyOnDemandUseCase', routeAfterOnDemandClassification)
  .addConditionalEdges('fetchProactiveCandidates', routeAfterCandidates)
  .addEdge('reasonProactive', 'persistFindings')
  .addEdge('persistFindings', 'completeRun')
  .addEdge('answerGenericOnDemand', 'completeRun')
  .addEdge('answerWeeklyPlanQuality', 'completeRun')
  .addEdge('answerRetroEvidence', 'completeRun')
  .addEdge('answerDirectorRisk', 'completeRun')
  .addEdge('completeRun', END)
  .compile();

export async function runFleetGraph(input: FleetGraphRunInput) {
  const runId = randomUUID();
  try {
    const initialState = {
      runId,
      workspaceId: input.workspaceId,
      triggerType: input.triggerType,
      triggerSource: input.triggerSource,
      actorUserId: input.actorUserId ?? null,
      contextDocumentId: input.contextDocumentId ?? null,
      userMessage: input.userMessage ?? null,
      useCase: null,
      workspace: null,
      context: null,
      useCaseContext: null,
      candidates: [],
      findings: [],
      chatAnswer: null,
      branch: null,
      tokenUsage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };
    const graphConfig = {
      tags: ['fleetgraph', input.triggerType],
      metadata: {
        workspace_id: input.workspaceId,
        run_id: runId,
        trigger_source: input.triggerSource,
      },
      runName: `FleetGraph ${input.triggerType}`,
    };
    let langSmithRunId: string | null = null;
    const tracedInvoke = traceable(
      async () => compiledFleetGraph.invoke(initialState, graphConfig),
      {
        name: `FleetGraph ${input.triggerType}`,
        run_type: 'chain',
        tags: ['fleetgraph', input.triggerType],
        metadata: {
          workspace_id: input.workspaceId,
          run_id: runId,
          trigger_source: input.triggerSource,
          trigger_type: input.triggerType,
        },
        on_start: (runTree) => {
          langSmithRunId = runTree?.id ?? null;
        },
      }
    );

    const result = await tracedInvoke();
    const traceUrl = await resolveFleetGraphTraceUrl(langSmithRunId);
    if (traceUrl) {
      await pool.query<never>(
        `UPDATE fleetgraph_runs
         SET trace_url = $1
         WHERE id = $2`,
        [traceUrl, runId]
      );
    }

    return {
      ...result,
      traceUrl,
    };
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
    use_case: result.useCase,
    trace_url: result.traceUrl ?? null,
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
       d.title AS target_title,
       ap.id AS fleetgraph_action_id,
       ap.action_type AS fleetgraph_action_type,
       ap.status AS fleetgraph_action_status,
       ap.payload AS fleetgraph_action_payload,
       ap.target_user_id AS fleetgraph_action_target_user_id,
       action_user.name AS fleetgraph_action_target_user_name
     FROM fleetgraph_findings f
     LEFT JOIN documents d ON d.id = f.target_document_id
     LEFT JOIN LATERAL (
       SELECT *
       FROM fleetgraph_action_proposals proposal
       WHERE proposal.finding_id = f.id
         AND proposal.status = 'pending'
       ORDER BY proposal.created_at DESC
       LIMIT 1
     ) ap ON true
     LEFT JOIN users action_user ON action_user.id = ap.target_user_id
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
            trace_url, created_at, completed_at
     FROM fleetgraph_runs
     WHERE workspace_id = $1
     ORDER BY created_at DESC
     LIMIT $2`,
    [workspaceId, limit]
  );

  return result.rows;
}

async function getDocumentContext(
  workspaceId: string,
  documentId: string,
  options: { publicVisibleOnly?: boolean } = {}
): Promise<DocumentContext | null> {
  const publicDocumentFilter = options.publicVisibleOnly ? "AND visibility = 'workspace'" : '';
  const publicAssociationFilter = options.publicVisibleOnly ? "AND d.visibility = 'workspace'" : '';
  const documentResult = await pool.query(
    `SELECT id, document_type, title, properties, content, updated_at
     FROM documents
     WHERE id = $1
       AND workspace_id = $2
       ${publicDocumentFilter}
       AND archived_at IS NULL
       AND deleted_at IS NULL`,
    [documentId, workspaceId]
  );

  if (documentResult.rows.length === 0) {
    if (options.publicVisibleOnly) {
      return null;
    }
    throw new Error('Context document not found for FleetGraph chat.');
  }

  const doc = documentResult.rows[0];
  const associationsResult = await pool.query(
    `SELECT d.id, da.relationship_type AS type, d.title, d.document_type
     FROM document_associations da
     JOIN documents d ON d.id = da.related_id
     WHERE da.document_id = $1
       AND d.workspace_id = $2
       ${publicAssociationFilter}
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     UNION
     SELECT d.id, da.relationship_type AS type, d.title, d.document_type
     FROM document_associations da
     JOIN documents d ON d.id = da.document_id
     WHERE da.related_id = $1
       AND d.workspace_id = $2
       ${publicAssociationFilter}
       AND d.archived_at IS NULL
       AND d.deleted_at IS NULL
     LIMIT 30`,
    [documentId, workspaceId]
  );

  const relatedResult = await pool.query(
    `SELECT d.id, d.document_type, d.title, d.properties, d.updated_at
     FROM documents d
     WHERE d.workspace_id = $1
       ${publicAssociationFilter}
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
