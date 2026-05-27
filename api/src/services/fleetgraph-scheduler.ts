import { pool } from '../db/client.js';
import { runFleetGraphProactive } from './fleetgraph.js';

let schedulerTimer: NodeJS.Timeout | null = null;
let schedulerRunning = false;
const schedulerAdvisoryLockKey = 7472101;

export function startFleetGraphScheduler(): void {
  if (process.env.NODE_ENV === 'test') return;
  if (process.env.FLEETGRAPH_SCHEDULER_ENABLED === 'false') return;
  if (schedulerTimer) return;

  const intervalMs = Number.parseInt(process.env.FLEETGRAPH_POLL_INTERVAL_MS || '120000', 10);
  const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs >= 30000 ? intervalMs : 120000;

  const tick = () => {
    runSchedulerOnce().catch((error) => {
      console.error('[FleetGraph] Scheduler run failed:', error);
    });
  };

  setTimeout(tick, 10_000);
  schedulerTimer = setInterval(tick, safeIntervalMs);
  console.log(`[FleetGraph] Scheduler enabled (${safeIntervalMs}ms interval)`);
}

export async function runSchedulerOnce(): Promise<void> {
  if (schedulerRunning) return;
  schedulerRunning = true;
  const client = await pool.connect();
  let lockAcquired = false;

  try {
    const lockResult = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
      [schedulerAdvisoryLockKey]
    );
    lockAcquired = lockResult.rows[0]?.acquired === true;
    if (!lockAcquired) {
      console.log('[FleetGraph] Scheduler skipped; another instance holds the lock');
      return;
    }

    const workspaces = await client.query(
      `SELECT id
       FROM workspaces
       WHERE archived_at IS NULL
         AND fleetgraph_polling_enabled IS TRUE
       ORDER BY created_at ASC`
    );

    for (const workspace of workspaces.rows) {
      await runFleetGraphProactive(String(workspace.id), 'scheduler');
    }
  } finally {
    if (lockAcquired) {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [schedulerAdvisoryLockKey]).catch((error) => {
        console.error('[FleetGraph] Scheduler lock release failed:', error);
      });
    }
    client.release();
    schedulerRunning = false;
  }
}

export function stopFleetGraphScheduler(): void {
  if (!schedulerTimer) return;
  clearInterval(schedulerTimer);
  schedulerTimer = null;
}
