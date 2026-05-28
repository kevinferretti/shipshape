/**
 * Accountability Routes
 *
 * Inference-based action items - computes what needs attention from current state.
 * No issues are created; items are computed dynamically on each request.
 */

import { Router, Request, Response } from 'express';
import { authMiddleware, assertAuthContext } from '../middleware/auth.js';
import { checkMissingAccountability } from '../services/accountability.js';
import { getOpenFleetGraphFindingsForUser } from '../services/fleetgraph.js';

const router = Router();

interface ActionItemResponse {
  id: string;
  title: string;
  state: string;
  priority: string;
  ticket_number: number;
  display_id: string;
  is_system_generated: boolean;
  accountability_type: string;
  accountability_target_id: string | null;
  target_title: string;
  due_date: string | null;
  days_overdue: number;
  person_id: string | null;
  project_id: string | null;
  week_number: number | null;
  [key: string]: unknown;
}

/**
 * GET /api/accountability/action-items
 *
 * Returns all action items for the current user via inference.
 * Computes items dynamically from project/sprint state - no issues created.
 *
 * Response shape matches ActionItemsModal expectations:
 * - id: synthetic ID for the item (e.g., "standup-{sprintId}")
 * - title: human-readable message
 * - accountability_type: one of 7 types
 * - accountability_target_id: the document to navigate to
 * - target_title: title of the target document
 * - due_date: when the item is due (if applicable)
 * - days_overdue: positive if past due, 0 if due today, negative if upcoming
 */
router.get('/action-items', authMiddleware, async (req: Request, res: Response) => {
  try {
    assertAuthContext(req);
    const userId = req.userId;
    const workspaceId = req.workspaceId;

    // Get all missing accountability items via inference
    const missingItems = await checkMissingAccountability(userId, workspaceId);
    const fleetGraphFindings = await getOpenFleetGraphFindingsForUser(workspaceId, userId);

    // Calculate days overdue for each item
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);

    const items: ActionItemResponse[] = missingItems.map((item) => {
      let daysOverdue = -999; // Default for items with no due date

      if (item.dueDate) {
        const dueDate = new Date(item.dueDate + 'T00:00:00Z');
        const diffTime = today.getTime() - dueDate.getTime();
        daysOverdue = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      } else if (item.type === 'changes_requested_plan' || item.type === 'changes_requested_retro') {
        // Changes requested items have no due date but should show as "due today" urgency
        daysOverdue = 0;
      }

      return {
        // Synthetic ID for the item (not a real document ID)
        id: `${item.type}-${item.targetId}`,
        // Title is the human-readable message
        title: item.message,
        // These fields exist for compatibility but are not used for inference items
        state: 'todo',
        priority: 'high',
        ticket_number: 0,
        display_id: '',
        is_system_generated: true,
        // Key accountability fields
        accountability_type: item.type,
        accountability_target_id: item.targetId,
        target_title: item.targetTitle,
        due_date: item.dueDate,
        days_overdue: daysOverdue,
        // Additional metadata for weekly_plan navigation
        person_id: item.personId || null,
        project_id: item.projectId || null,
        week_number: item.weekNumber || null,
      };
    });

    const fleetGraphItems = fleetGraphFindings.map((finding) => {
      const createdAt = finding.created_at instanceof Date
        ? finding.created_at
        : new Date(finding.created_at);
      const createdDate = new Date(Date.UTC(
        createdAt.getUTCFullYear(),
        createdAt.getUTCMonth(),
        createdAt.getUTCDate()
      ));
      const diffTime = today.getTime() - createdDate.getTime();
      const daysOverdue = Math.floor(diffTime / (1000 * 60 * 60 * 24));

      return {
        id: `fleetgraph-${finding.id}`,
        title: finding.title,
        state: 'todo',
        priority: finding.severity === 'critical' || finding.severity === 'high' ? 'high' : 'medium',
        ticket_number: 0,
        display_id: '',
        is_system_generated: true,
        accountability_type: 'fleetgraph_finding',
        accountability_target_id: finding.target_document_id,
        target_title: finding.target_title || 'FleetGraph finding',
        due_date: createdDate.toISOString().split('T')[0] || null,
        days_overdue: daysOverdue,
        person_id: null,
        project_id: null,
        week_number: null,
        fleetgraph_finding_id: finding.id,
        fleetgraph_summary: finding.summary,
        fleetgraph_recommendation: finding.recommendation,
        fleetgraph_severity: finding.severity,
        fleetgraph_action_id: finding.fleetgraph_action_id || null,
        fleetgraph_action_type: finding.fleetgraph_action_type || null,
        fleetgraph_action_status: finding.fleetgraph_action_status || null,
        fleetgraph_action_target_user_id: finding.fleetgraph_action_target_user_id || null,
        fleetgraph_action_target_user_name: finding.fleetgraph_action_target_user_name || null,
        fleetgraph_action_payload: finding.fleetgraph_action_payload || null,
      };
    });

    items.push(...fleetGraphItems);

    // Sort by urgency: overdue first (highest days_overdue), then by due date
    items.sort((a, b) => {
      // Items with due dates come before items without
      if (a.due_date && !b.due_date) return -1;
      if (!a.due_date && b.due_date) return 1;
      // Within items with due dates, sort by days_overdue (most overdue first)
      if (a.due_date && b.due_date) {
        return b.days_overdue - a.days_overdue;
      }
      // For items without due dates, maintain original order
      return 0;
    });

    const has_overdue = items.some(item => item.days_overdue > 0);
    const has_due_today = items.some(item => item.days_overdue === 0);

    res.json({
      items,
      total: items.length,
      has_overdue,
      has_due_today,
    });
  } catch (err) {
    console.error('Get accountability action items error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
