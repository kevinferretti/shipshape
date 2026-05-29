import type { PoolClient } from 'pg';
import { pool } from '../db/client.js';
import { broadcastToUser } from '../collaboration/index.js';

export type FleetGraphFindingAction = 'snooze' | 'resolve';

export class FleetGraphFindingError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'FleetGraphFindingError';
    this.statusCode = statusCode;
  }
}

export async function updateFleetGraphFinding(params: {
  workspaceId: string;
  userId: string;
  findingId: string;
  action: FleetGraphFindingAction;
}) {
  const client = await pool.connect();

  try {
    await client.query<never>('BEGIN');

    const findingResult = await client.query(
      `SELECT id, target_user_id
       FROM fleetgraph_findings
       WHERE id = $1
         AND workspace_id = $2
         AND status = 'open'
         AND (target_user_id = $3 OR target_user_id IS NULL)
       FOR UPDATE`,
      [params.findingId, params.workspaceId, params.userId]
    );

    if (findingResult.rows.length === 0) {
      throw new FleetGraphFindingError(404, 'Finding not found');
    }

    const updateResult = params.action === 'snooze'
      ? await snoozeFinding(client, params.findingId)
      : await resolveFinding(client, params);

    await client.query<never>('COMMIT');

    broadcastToUser(params.userId, 'fleetgraph:updated', {
      findingId: params.findingId,
      action: params.action,
    });

    return updateResult.rows[0];
  } catch (error) {
    await client.query<never>('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function snoozeFinding(client: PoolClient, findingId: string) {
  return client.query(
    `UPDATE fleetgraph_findings
     SET snoozed_until = now() + interval '24 hours',
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [findingId]
  );
}

async function resolveFinding(
  client: PoolClient,
  params: { workspaceId: string; userId: string; findingId: string }
) {
  const updateResult = await client.query(
    `UPDATE fleetgraph_findings
     SET status = 'resolved',
         resolved_at = now(),
         resolved_by = $2,
         updated_at = now()
     WHERE id = $1
     RETURNING *`,
    [params.findingId, params.userId]
  );

  await client.query<never>(
    `UPDATE fleetgraph_action_proposals
     SET status = 'expired',
         decided_by = $3,
         decided_at = now(),
         updated_at = now(),
         error = NULL
     WHERE finding_id = $1
       AND workspace_id = $2
       AND status = 'pending'`,
    [params.findingId, params.workspaceId, params.userId]
  );

  return updateResult;
}
