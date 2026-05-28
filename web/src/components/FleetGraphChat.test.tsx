import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { apiPost } from '@/lib/api';
import { FleetGraphChat } from './FleetGraphChat';

vi.mock('@/lib/api', () => ({
  apiPost: vi.fn(),
}));

const mockedApiPost = vi.mocked(apiPost);

describe('FleetGraphChat', () => {
  beforeEach(() => {
    mockedApiPost.mockReset();
  });

  it('executes a pending proposed action only through the approve endpoint', async () => {
    mockedApiPost
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          answer: 'I found an executable assignment proposal.',
          proposed_actions: [{
            id: 'action-1',
            action_type: 'assign_issue',
            label: 'Assign issue',
            description: 'Assign this issue to the project owner.',
            requires_confirmation: true,
            status: 'pending',
          }],
        }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ status: 'executed' }),
      } as Response);

    render(
      <FleetGraphChat
        documentId="issue-1"
        documentTitle="Unowned issue"
        documentType="issue"
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open FleetGraph' }));
    fireEvent.change(screen.getByPlaceholderText('Ask FleetGraph...'), {
      target: { value: 'Assign this issue' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send to FleetGraph' }));

    expect(await screen.findByText('Assign issue')).toBeInTheDocument();
    expect(mockedApiPost).toHaveBeenCalledWith('/api/fleetgraph/chat', {
      document_id: 'issue-1',
      message: 'Assign this issue',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      expect(mockedApiPost).toHaveBeenCalledWith('/api/fleetgraph/actions/action-1/approve');
    });
    expect(await screen.findByText('Status: executed')).toBeInTheDocument();
  });
});
