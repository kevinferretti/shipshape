import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiPost } from '@/lib/api';
import { useActionItemsQuery } from '@/hooks/useActionItemsQuery';
import { ActionItemsModal } from './ActionItemsModal';

vi.mock('@/lib/api', () => ({
  apiPost: vi.fn(),
}));

vi.mock('@/hooks/useActionItemsQuery', () => ({
  actionItemsKeys: {
    all: ['action-items'],
    list: () => ['action-items', 'list'],
  },
  useActionItemsQuery: vi.fn(),
}));

const mockedApiPost = vi.mocked(apiPost);
const mockedUseActionItemsQuery = vi.mocked(useActionItemsQuery);

describe('ActionItemsModal FleetGraph actions', () => {
  beforeEach(() => {
    mockedApiPost.mockReset();
    mockedUseActionItemsQuery.mockReturnValue({
      data: {
        items: [{
          id: 'item-1',
          title: 'Unowned urgent issue',
          state: 'backlog',
          priority: 'urgent',
          ticket_number: 123,
          display_id: 'ISS-123',
          due_date: null,
          is_system_generated: true,
          accountability_type: 'fleetgraph_finding',
          accountability_target_id: 'issue-1',
          target_title: 'Issue target',
          days_overdue: 0,
          fleetgraph_finding_id: 'finding-1',
          fleetgraph_summary: 'The issue needs an owner.',
          fleetgraph_recommendation: 'Assign this issue.',
          fleetgraph_severity: 'high',
          fleetgraph_action_id: 'action-1',
          fleetgraph_action_type: 'assign_issue',
          fleetgraph_action_status: 'pending',
          fleetgraph_action_target_user_id: 'user-1',
          fleetgraph_action_target_user_name: 'Project Owner',
          fleetgraph_action_payload: { assignee_id: 'user-1' },
        }],
        total: 1,
        has_overdue: true,
        has_due_today: false,
      },
      isLoading: false,
    } as unknown as ReturnType<typeof useActionItemsQuery>);
  });

  it('calls approve and reject endpoints for pending FleetGraph action proposals', async () => {
    mockedApiPost.mockResolvedValue({ ok: true, json: async () => ({}) } as Response);
    const queryClient = new QueryClient();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <ActionItemsModal open onClose={vi.fn()} />
        </BrowserRouter>
      </QueryClientProvider>
    );

    expect(await screen.findByText('Assign to Project Owner')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Approve FleetGraph assignment of Unowned urgent issue to Project Owner/ }));
    await waitFor(() => {
      expect(mockedApiPost).toHaveBeenCalledWith('/api/fleetgraph/actions/action-1/approve');
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['action-items'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['document', 'issue-1'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['issues'] });

    fireEvent.click(screen.getByRole('button', { name: /Reject FleetGraph action/ }));
    await waitFor(() => {
      expect(mockedApiPost).toHaveBeenCalledWith('/api/fleetgraph/actions/action-1/reject');
    });
  });
});
