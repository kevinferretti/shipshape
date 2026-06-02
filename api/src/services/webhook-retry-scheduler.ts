const RETRY_DELAYS_MS = [
  1_000,
  4_000,
  16_000,
  60_000,
  5 * 60_000,
  30 * 60_000,
] as const;

const DEFAULT_JITTER_RATIO = 0.2;

export type WebhookRetryClock = {
  now(): Date;
};

export type WebhookRetrySchedulerOptions = {
  clock?: WebhookRetryClock;
  random?: () => number;
  jitterRatio?: number;
};

export type WebhookRetryDecision = {
  nextAttemptAt: Date;
  delayMs: number;
};

export class WebhookRetrySchedule {
  private readonly clock: WebhookRetryClock;
  private readonly random: () => number;
  private readonly jitterRatio: number;

  constructor(options: WebhookRetrySchedulerOptions = {}) {
    this.clock = options.clock ?? { now: () => new Date() };
    this.random = options.random ?? Math.random;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
  }

  nextDelayForFailure(failureCount: number): WebhookRetryDecision | null {
    if (failureCount < 1) {
      throw new Error('failureCount must be positive');
    }

    const baseDelayMs = RETRY_DELAYS_MS[failureCount - 1];
    if (baseDelayMs === undefined) return null;

    const jitter = this.jitterRatio <= 0
      ? 0
      : Math.round(baseDelayMs * this.jitterRatio * ((this.random() * 2) - 1));
    const delayMs = Math.max(0, baseDelayMs + jitter);

    return {
      delayMs,
      nextAttemptAt: new Date(this.clock.now().getTime() + delayMs),
    };
  }
}

export class InProcessWebhookRetryScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly tick: () => Promise<void>,
    private readonly intervalMs = 1_000
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) => {
        console.error('Webhook retry scheduler tick failed:', error);
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.tick();
    } finally {
      this.running = false;
    }
  }
}
