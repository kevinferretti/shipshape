import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { authMiddleware, workspaceAdminMiddleware, assertAuthContext } from '../middleware/auth.js';
import {
  getRecentFleetGraphRuns,
  runFleetGraphChat,
  runFleetGraphProactive,
} from '../services/fleetgraph.js';
import {
  approveFleetGraphActionProposal,
  FleetGraphActionError,
  rejectFleetGraphActionProposal,
} from '../services/fleetgraph-actions.js';
import { getSchedulerConcurrency } from '../services/fleetgraph-scheduler.js';
import { broadcastToUser } from '../collaboration/index.js';

const router = Router();

const chatSchema = z.object({
  document_id: z.string().uuid(),
  message: z.string().min(1).max(4000),
});

const runSchema = z.object({
  workspace_id: z.string().uuid().optional(),
});

const settingsSchema = z.object({
  polling_enabled: z.boolean(),
});

const findingIdSchema = z.string().uuid();
const actionIdSchema = z.string().uuid();

function isGlobalSchedulerEnabled() {
  return process.env.FLEETGRAPH_SCHEDULER_ENABLED !== 'false';
}

function getPollIntervalMs() {
  const intervalMs = Number.parseInt(process.env.FLEETGRAPH_POLL_INTERVAL_MS || '120000', 10);
  return Number.isFinite(intervalMs) && intervalMs >= 30000 ? intervalMs : 120000;
}

async function getWorkspacePollingEnabled(workspaceId: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT fleetgraph_polling_enabled
     FROM workspaces
     WHERE id = $1
       AND archived_at IS NULL`,
    [workspaceId]
  );

  return result.rows[0]?.fleetgraph_polling_enabled !== false;
}

function buildSettingsResponse(pollingEnabled: boolean) {
  const schedulerEnabled = isGlobalSchedulerEnabled();
  return {
    polling_enabled: pollingEnabled,
    scheduler_enabled: schedulerEnabled,
    effective_polling_enabled: schedulerEnabled && pollingEnabled,
    poll_interval_ms: getPollIntervalMs(),
    openai_configured: Boolean(process.env.OPENAI_API_KEY),
    langsmith_configured: Boolean(process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY),
    model: process.env.FLEETGRAPH_OPENAI_MODEL || 'gpt-5.4-mini',
    scheduler_concurrency: getSchedulerConcurrency(),
    trace_sharing_enabled: process.env.FLEETGRAPH_SHARE_TRACES === 'true',
  };
}

router.get('/status', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const pollingEnabled = await getWorkspacePollingEnabled(req.workspaceId);
    const runs = await getRecentFleetGraphRuns(req.workspaceId, 5);
    res.json({
      openai_configured: Boolean(process.env.OPENAI_API_KEY),
      langsmith_configured: Boolean(process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY),
      scheduler_enabled: isGlobalSchedulerEnabled(),
      polling_enabled: pollingEnabled,
      effective_polling_enabled: isGlobalSchedulerEnabled() && pollingEnabled,
      model: process.env.FLEETGRAPH_OPENAI_MODEL || 'gpt-5.4-mini',
      scheduler_concurrency: getSchedulerConcurrency(),
      trace_sharing_enabled: process.env.FLEETGRAPH_SHARE_TRACES === 'true',
      recent_runs: runs,
    });
  } catch (error) {
    console.error('FleetGraph status error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/settings', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const pollingEnabled = await getWorkspacePollingEnabled(req.workspaceId);
    res.json({
      success: true,
      data: buildSettingsResponse(pollingEnabled),
    });
  } catch (error) {
    console.error('FleetGraph settings error:', error);
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  }
});

router.patch('/settings', authMiddleware, workspaceAdminMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const parsed = settingsSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'Invalid input' },
        details: parsed.error.errors,
      });
      return;
    }

    const result = await pool.query(
      `UPDATE workspaces
       SET fleetgraph_polling_enabled = $1,
           updated_at = now()
       WHERE id = $2
         AND archived_at IS NULL
       RETURNING fleetgraph_polling_enabled`,
      [parsed.data.polling_enabled, req.workspaceId]
    );

    if (result.rows.length === 0) {
      res.status(404).json({
        success: false,
        error: { code: 'NOT_FOUND', message: 'Workspace not found' },
      });
      return;
    }

    res.json({
      success: true,
      data: buildSettingsResponse(result.rows[0].fleetgraph_polling_enabled !== false),
    });
  } catch (error) {
    console.error('FleetGraph settings update error:', error);
    res.status(500).json({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  }
});

router.post('/run', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const parsed = runSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', details: parsed.error.errors });
      return;
    }

    const workspaceId = parsed.data.workspace_id || req.workspaceId;
    if (workspaceId !== req.workspaceId) {
      res.status(403).json({ error: 'Cannot run FleetGraph for another workspace' });
      return;
    }

    const result = await runFleetGraphProactive(workspaceId, 'manual');
    res.json({
      run_id: result.runId,
      branch: result.branch,
      trace_url: result.traceUrl ?? null,
      findings_count: result.findings.length,
      token_usage: result.tokenUsage,
    });
  } catch (error) {
    console.error('FleetGraph manual run error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'FleetGraph run failed' });
  }
});

router.post('/chat', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid input', details: parsed.error.errors });
      return;
    }

    const access = await pool.query(
      `SELECT id
       FROM documents
       WHERE id = $1
         AND workspace_id = $2
         AND archived_at IS NULL
         AND deleted_at IS NULL
         AND (
           visibility = 'workspace'
           OR created_by = $3
           OR (SELECT role FROM workspace_memberships WHERE workspace_id = $2 AND user_id = $3) = 'admin'
         )`,
      [parsed.data.document_id, req.workspaceId, req.userId]
    );

    if (access.rows.length === 0) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }

    const answer = await runFleetGraphChat({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      documentId: parsed.data.document_id,
      message: parsed.data.message,
    });

    res.json(answer);
  } catch (error) {
    console.error('FleetGraph chat error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'FleetGraph chat failed' });
  }
});

router.post('/findings/:id/snooze', authMiddleware, async (req: Request, res: Response) => {
  await updateFinding(req, res, 'snooze');
});

router.post('/findings/:id/resolve', authMiddleware, async (req: Request, res: Response) => {
  await updateFinding(req, res, 'resolve');
});

router.post('/actions/:id/approve', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const parsedId = actionIdSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(400).json({ error: 'Invalid action ID' });
      return;
    }

    const result = await approveFleetGraphActionProposal({
      workspaceId: req.workspaceId,
      userId: req.userId,
      actionId: parsedId.data,
    });

    res.json({ success: true, data: result });
  } catch (error) {
    handleFleetGraphActionRouteError(error, res);
  }
});

router.post('/actions/:id/reject', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const parsedId = actionIdSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(400).json({ error: 'Invalid action ID' });
      return;
    }

    const result = await rejectFleetGraphActionProposal({
      workspaceId: req.workspaceId,
      userId: req.userId,
      actionId: parsedId.data,
    });

    res.json({ success: true, data: result });
  } catch (error) {
    handleFleetGraphActionRouteError(error, res);
  }
});

function handleFleetGraphActionRouteError(error: unknown, res: Response) {
  if (error instanceof FleetGraphActionError) {
    res.status(error.statusCode).json({
      success: false,
      error: { code: error.code, message: error.message },
    });
    return;
  }

  console.error('FleetGraph action error:', error);
  res.status(500).json({
    success: false,
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  });
}

async function updateFinding(req: Request, res: Response, action: 'snooze' | 'resolve') {
  try {
    assertAuthContext(req);
    const parsedId = findingIdSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(400).json({ error: 'Invalid finding ID' });
      return;
    }

    const findingResult = await pool.query(
      `SELECT id, target_user_id
       FROM fleetgraph_findings
       WHERE id = $1
         AND workspace_id = $2
         AND status = 'open'
         AND (target_user_id = $3 OR target_user_id IS NULL)`,
      [parsedId.data, req.workspaceId, req.userId]
    );

    if (findingResult.rows.length === 0) {
      res.status(404).json({ error: 'Finding not found' });
      return;
    }

    const updateResult = action === 'snooze'
      ? await pool.query(
          `UPDATE fleetgraph_findings
           SET snoozed_until = now() + interval '24 hours',
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [parsedId.data]
        )
      : await pool.query(
          `UPDATE fleetgraph_findings
           SET status = 'resolved',
               resolved_at = now(),
               resolved_by = $2,
               updated_at = now()
           WHERE id = $1
           RETURNING *`,
          [parsedId.data, req.userId]
        );

    broadcastToUser(req.userId, 'fleetgraph:updated', {
      findingId: parsedId.data,
      action,
    });

    res.json(updateResult.rows[0]);
  } catch (error) {
    console.error('FleetGraph finding update error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
}

export default router;
