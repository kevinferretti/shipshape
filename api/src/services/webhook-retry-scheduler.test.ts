import { describe, expect, it, vi } from 'vitest';
import { InProcessWebhookRetryScheduler, WebhookRetrySchedule } from './webhook-retry-scheduler.js';

describe('WebhookRetrySchedule', () => {
  it('schedules the retry sequence with a fake clock and deterministic jitter', () => {
    const clock = { now: () => new Date('2026-06-02T00:00:00.000Z') };
    const schedule = new WebhookRetrySchedule({
      clock,
      random: () => 0,
      jitterRatio: 0.2,
    });

    expect([1, 2, 3, 4, 5, 6].map((failureCount) => {
      const decision = schedule.nextDelayForFailure(failureCount);
      return {
        delayMs: decision?.delayMs,
        nextAttemptAt: decision?.nextAttemptAt.toISOString(),
      };
    })).toEqual([
      { delayMs: 1_000, nextAttemptAt: '2026-06-02T00:00:01.000Z' },
      { delayMs: 4_000, nextAttemptAt: '2026-06-02T00:00:04.000Z' },
      { delayMs: 16_000, nextAttemptAt: '2026-06-02T00:00:16.000Z' },
      { delayMs: 60_000, nextAttemptAt: '2026-06-02T00:01:00.000Z' },
      { delayMs: 300_000, nextAttemptAt: '2026-06-02T00:05:00.000Z' },
      { delayMs: 1_800_000, nextAttemptAt: '2026-06-02T00:30:00.000Z' },
    ]);

    expect(schedule.nextDelayForFailure(7)).toBeNull();
  });

  it('adds jitter without scheduling before the base delay', () => {
    const clock = { now: () => new Date('2026-06-02T00:00:00.000Z') };

    expect(new WebhookRetrySchedule({ clock, random: () => 0, jitterRatio: 0.2 })
      .nextDelayForFailure(1)?.delayMs).toBe(1_000);
    expect(new WebhookRetrySchedule({ clock, random: () => 1, jitterRatio: 0.2 })
      .nextDelayForFailure(1)?.delayMs).toBe(1_200);
  });
});

describe('InProcessWebhookRetryScheduler', () => {
  it('runs due work on a fake timer without overlapping ticks', async () => {
    vi.useFakeTimers();
    try {
      let resolveTick: (() => void) | undefined;
      const tick = vi.fn(() => new Promise<void>((resolve) => {
        resolveTick = resolve;
      }));
      const scheduler = new InProcessWebhookRetryScheduler(tick, 100);

      scheduler.start();
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(tick).toHaveBeenCalledTimes(1);

      resolveTick?.();
      await vi.runOnlyPendingTimersAsync();
      await vi.advanceTimersByTimeAsync(100);
      expect(tick).toHaveBeenCalledTimes(2);

      scheduler.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
