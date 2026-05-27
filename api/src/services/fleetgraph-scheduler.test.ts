import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    connect: vi.fn(),
  },
}));

vi.mock('./fleetgraph.js', () => ({
  runFleetGraphProactive: vi.fn(),
}));

import { pool } from '../db/client.js';
import { runFleetGraphProactive } from './fleetgraph.js';
import { runSchedulerOnce } from './fleetgraph-scheduler.js';

describe('FleetGraph scheduler', () => {
  beforeEach(() => {
    vi.mocked(pool.connect).mockReset();
    vi.mocked(runFleetGraphProactive).mockReset();
  });

  it('only runs proactive FleetGraph for workspaces with polling enabled', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ acquired: true }] })
        .mockResolvedValueOnce({ rows: [{ id: 'enabled-workspace' }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };
    vi.mocked(pool.connect).mockResolvedValue(client as never);

    await runSchedulerOnce();

    expect(client.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('fleetgraph_polling_enabled IS TRUE')
    );
    expect(runFleetGraphProactive).toHaveBeenCalledTimes(1);
    expect(runFleetGraphProactive).toHaveBeenCalledWith('enabled-workspace', 'scheduler');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
