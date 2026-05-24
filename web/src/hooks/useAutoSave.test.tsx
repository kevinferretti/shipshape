import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAutoSave, type AutoSaveStatus } from './useAutoSave';

describe('useAutoSave', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('reports a failed save after the configured retries are exhausted', async () => {
    const statuses: AutoSaveStatus[] = [];
    const errors: unknown[] = [];
    const saveError = new Error('network unavailable');
    const onSave = vi.fn().mockRejectedValue(saveError);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const { result } = renderHook(() =>
      useAutoSave({
        onSave,
        maxRetries: 0,
        onStatusChange: (status) => statuses.push(status),
        onError: (error) => errors.push(error),
      })
    );

    act(() => {
      result.current('Unsaved title');
    });

    await waitFor(() => expect(statuses).toContain('error'));

    expect(onSave).toHaveBeenCalledWith('Unsaved title');
    expect(statuses).toEqual(['saving', 'error']);
    expect(errors).toEqual([saveError]);
  });

  it('does not schedule a duplicate trailing save after an immediate save', async () => {
    vi.useFakeTimers();
    const onSave = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() =>
      useAutoSave({
        onSave,
        throttleMs: 500,
      })
    );

    await act(async () => {
      result.current('Title');
      await Promise.resolve();
    });

    expect(onSave).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });

    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
