import { describe, expect, it } from 'vitest';
import { getBulkIssueResultFeedback } from './IssuesList';

describe('getBulkIssueResultFeedback', () => {
  it('does not report success when every requested issue failed', () => {
    const feedback = getBulkIssueResultFeedback('delete', 2, {
      updated: [],
      failed: [
        { id: 'issue-1', error: 'Not found' },
        { id: 'issue-2', error: 'No access' },
      ],
    });

    expect(feedback).toEqual({
      message: 'No issues deleted. 2 failed.',
      type: 'error',
      successfulIds: [],
    });
  });

  it('reports partial success and returns only successful issue IDs for undo', () => {
    const feedback = getBulkIssueResultFeedback('archive', 3, {
      updated: [{ id: 'issue-1' }, { id: 'issue-2' }],
      failed: [{ id: 'issue-3', error: 'No access' }],
    });

    expect(feedback).toEqual({
      message: '2 of 3 issues archived; 1 failed.',
      type: 'error',
      successfulIds: ['issue-1', 'issue-2'],
    });
  });
});
