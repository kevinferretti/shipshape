import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  getFleetGraphContext: vi.fn(),
  getFleetGraphUseCaseContext: vi.fn(),
  listFleetGraphProactiveCandidates: vi.fn(),
  invoke: vi.fn(),
  createFleetGraphPublicApiToken: vi.fn(),
}));

vi.mock('../db/client.js', () => ({
  pool: {
    query: mocks.query,
  },
}));

vi.mock('@ship/sdk', () => ({
  ShipClient: vi.fn().mockImplementation(function ShipClient() {
    return {
      agent: {
        getFleetGraphContext: mocks.getFleetGraphContext,
        getFleetGraphUseCaseContext: mocks.getFleetGraphUseCaseContext,
        listFleetGraphProactiveCandidates: mocks.listFleetGraphProactiveCandidates,
      },
    };
  }),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: vi.fn().mockImplementation(function ChatOpenAI() {
    return {
      invoke: mocks.invoke,
    };
  }),
}));

vi.mock('./fleetgraph-actions.js', () => ({
  createFleetGraphActionProposal: vi.fn(),
}));

vi.mock('./oauth-fleetgraph-agent.js', () => ({
  FLEETGRAPH_AGENT_PUBLIC_API_SCOPES: ['documents:read', 'issues:read', 'sprints:read', 'issues:write'],
  createFleetGraphPublicApiToken: mocks.createFleetGraphPublicApiToken,
  getFleetGraphPublicApiBaseUrl: vi.fn(() => 'https://ship.example.com'),
}));

vi.mock('./fleetgraph-observability.js', () => ({
  resolveFleetGraphTraceUrl: vi.fn(async () => null),
}));

import { runFleetGraphChat } from './fleetgraph.js';

describe('FleetGraph public API read path', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000001';
  const actorUserId = '00000000-0000-4000-8000-000000000002';
  const documentId = '00000000-0000-4000-8000-000000000003';

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_READS_ENABLED;
    process.env.FLEETGRAPH_PUBLIC_API_BASE_URL = 'https://ship.example.com';
    process.env.OPENAI_API_KEY = 'test-key';
    mocks.query.mockResolvedValue({ rows: [] });
    mocks.createFleetGraphPublicApiToken.mockResolvedValue('pf_at_test');
    mocks.getFleetGraphContext.mockResolvedValue({
      workspace: { id: workspaceId, name: 'Workspace', sprint_start_date: '2026-01-01' },
      context: {
        id: documentId,
        document_type: 'weekly_plan',
        title: 'Weekly plan',
        properties: {
          person_id: '00000000-0000-4000-8000-000000000004',
          project_id: '00000000-0000-4000-8000-000000000005',
          week_number: 12,
        },
        updated_at: '2026-01-01T00:00:00.000Z',
        content_text: 'Plan text',
        associations: [],
        related_documents: [],
      },
    });
    mocks.getFleetGraphUseCaseContext.mockResolvedValue({
      context: {
        workspace: { id: workspaceId, name: 'Workspace', sprint_start_date: '2026-01-01' },
        use_case: 'weekly_plan_quality',
        current_plan: { id: documentId, title: 'Weekly plan' },
        allocated_or_related_issues: [],
        recent_standups: [],
        matching_retro: null,
        user_question: 'How is this plan?',
      },
    });
    mocks.invoke.mockResolvedValue({
      content: JSON.stringify({
        answer: 'The plan is reviewable.',
        proposed_actions: [],
      }),
      usage_metadata: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    });
  });

  it('loads specialized on-demand context through the SDK when public API reads are unset', async () => {
    const result = await runFleetGraphChat({
      workspaceId,
      actorUserId,
      documentId,
      message: 'How is this plan?',
    });

    expect(result.use_case).toBe('weekly_plan_quality');
    expect(result.answer).toBe('The plan is reviewable.');
    expect(mocks.getFleetGraphContext).toHaveBeenCalledWith({ document_id: documentId });
    expect(mocks.getFleetGraphUseCaseContext).toHaveBeenCalledWith({
      document_id: documentId,
      use_case: 'weekly_plan_quality',
      user_message: 'How is this plan?',
    });
    expect(mocks.createFleetGraphPublicApiToken).toHaveBeenCalledWith({
      workspaceId,
      userId: actorUserId,
      scopes: ['documents:read', 'issues:read', 'sprints:read'],
    });
  });
});
