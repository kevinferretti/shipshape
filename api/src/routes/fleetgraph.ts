import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import { authMiddleware, assertAuthContext } from '../middleware/auth.js';
import {
  getRecentFleetGraphRuns,
  runFleetGraphChat,
  runFleetGraphProactive,
} from '../services/fleetgraph.js';
import { broadcastToUser } from '../collaboration/index.js';

const router = Router();

const chatSchema = z.object({
  document_id: z.string().uuid(),
  message: z.string().min(1).max(4000),
});

const runSchema = z.object({
  workspace_id: z.string().uuid().optional(),
});

const findingIdSchema = z.string().uuid();

router.get('/status', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const runs = await getRecentFleetGraphRuns(req.workspaceId, 5);
    res.json({
      openai_configured: Boolean(process.env.OPENAI_API_KEY),
      langsmith_configured: Boolean(process.env.LANGSMITH_API_KEY || process.env.LANGCHAIN_API_KEY),
      scheduler_enabled: process.env.FLEETGRAPH_SCHEDULER_ENABLED !== 'false',
      model: process.env.FLEETGRAPH_OPENAI_MODEL || 'gpt-5.4-mini',
      recent_runs: runs,
    });
  } catch (error) {
    console.error('FleetGraph status error:', error);
    res.status(500).json({ error: 'Internal server error' });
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
