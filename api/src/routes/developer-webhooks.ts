import { Router, Request, Response, NextFunction } from 'express';
import type { Router as RouterType } from 'express';
import { z } from 'zod';
import { pool } from '../db/client.js';
import {
  authMiddleware,
  workspaceAdminMiddleware,
  assertAuthContext,
  assertUserContext,
} from '../middleware/auth.js';
import { ERROR_CODES, HTTP_STATUS } from '@ship/shared';
import { eventRegistry, REQUIRED_EVENT_TYPES } from '../platform/events/EventRegistry.js';
import { WebhookService } from '../services/webhooks.js';
import { logAuditEvent } from '../services/audit.js';

const router: RouterType = Router();

const webhookEventTypeSchema = z.enum(REQUIRED_EVENT_TYPES);

const createWebhookSubscriptionSchema = z.object({
  oauth_app_id: z.string().uuid(),
  target_url: z.string().url().max(2048),
  event_types: z.array(webhookEventTypeSchema).min(1).max(10),
});

const updateWebhookSubscriptionSchema = z.object({
  target_url: z.string().url().max(2048).optional(),
  event_types: z.array(webhookEventTypeSchema).min(1).max(10).optional(),
  active: z.boolean().optional(),
}).strict().refine(
  (body) => body.target_url !== undefined || body.event_types !== undefined || body.active !== undefined,
  { message: 'At least one webhook subscription field is required' }
);

const deliveriesQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  status: z.preprocess((value) => {
    if (value === undefined) return undefined;
    const values = Array.isArray(value) ? value : [value];
    return values
      .flatMap((item) => String(item).split(','))
      .map((item) => item.trim())
      .filter(Boolean);
  }, z.array(z.enum(['pending', 'success', 'failed', 'dlq'])).max(4).optional().default([])),
});

router.use(rejectLegacyApiTokenAuth);
router.use(authMiddleware);
router.use(rejectApiTokenAuth);
router.use(workspaceAdminMiddleware);

router.get('/event-types', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);

    res.json({
      success: true,
      data: {
        event_types: eventRegistry.list().map((event) => ({
          type: event.type,
          schema_version: event.schemaVersion,
        })),
      },
    });
  } catch (error) {
    console.error('List developer webhook event types error:', error);
    sendInternalError(res, 'Failed to list webhook event types');
  }
});

router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);
    const subscriptions = await WebhookService.listSubscriptions(req.workspaceId);

    res.json({
      success: true,
      data: { subscriptions },
    });
  } catch (error) {
    console.error('List developer webhooks error:', error);
    sendInternalError(res, 'Failed to list webhook subscriptions');
  }
});

router.post('/', async (req: Request, res: Response): Promise<void> => {
  const parseResult = createWebhookSubscriptionSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Invalid request',
        details: parseResult.error.flatten(),
      },
    });
    return;
  }

  try {
    assertAuthContext(req);
    assertUserContext(req);

    const oauthApp = await pool.query<{ id: string; requested_scopes: string[] }>(
      `SELECT id, requested_scopes
       FROM oauth_apps
       WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`,
      [parseResult.data.oauth_app_id, req.workspaceId]
    );
    const app = oauthApp.rows[0];
    if (!app) {
      res.status(HTTP_STATUS.NOT_FOUND).json({
        success: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'OAuth app not found',
        },
      });
      return;
    }

    if (!app.requested_scopes.includes('webhooks:manage')) {
      res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'OAuth app must request webhooks:manage to own webhook subscriptions',
        },
      });
      return;
    }

    const subscription = await WebhookService.createSubscription({
      workspaceId: req.workspaceId,
      oauthAppId: app.id,
      userId: req.userId,
      targetUrl: parseResult.data.target_url,
      eventTypes: parseResult.data.event_types,
    });

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'webhook_subscription.created',
      resourceType: 'webhook_subscription',
      resourceId: subscription.id,
      details: {
        oauth_app_id: app.id,
        target_url: subscription.target_url,
        event_types: subscription.event_types,
      },
      req,
    });

    res.status(HTTP_STATUS.CREATED).json({
      success: true,
      data: {
        subscription: {
          ...subscription,
          warning: 'Save this signing secret now. It will not be shown again.',
        },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to create webhook subscription';
    if (message.includes('Webhook target_url') || message.includes('Unsupported webhook event type')) {
      res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message,
        },
      });
      return;
    }

    console.error('Create developer webhook error:', error);
    sendInternalError(res, 'Failed to create webhook subscription');
  }
});

router.post('/:id/rotate-secret', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);
    const subscription = await WebhookService.rotateSigningSecret(req.workspaceId, String(req.params.id));

    if (!subscription) {
      res.status(HTTP_STATUS.NOT_FOUND).json({
        success: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'Webhook subscription not found',
        },
      });
      return;
    }

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'webhook_subscription.secret_rotated',
      resourceType: 'webhook_subscription',
      resourceId: subscription.id,
      details: {
        target_url: subscription.target_url,
        signing_secret_version: subscription.signing_secret_version,
      },
      req,
    });

    res.json({
      success: true,
      data: {
        subscription: {
          ...subscription,
          warning: 'Save this signing secret now. It will not be shown again.',
        },
      },
    });
  } catch (error) {
    console.error('Rotate developer webhook secret error:', error);
    sendInternalError(res, 'Failed to rotate webhook signing secret');
  }
});

router.patch('/:id', async (req: Request, res: Response): Promise<void> => {
  const parseResult = updateWebhookSubscriptionSchema.safeParse(req.body);
  if (!parseResult.success) {
    res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Invalid request',
        details: parseResult.error.flatten(),
      },
    });
    return;
  }

  try {
    assertAuthContext(req);
    const subscription = await WebhookService.updateSubscription({
      workspaceId: req.workspaceId,
      subscriptionId: String(req.params.id),
      targetUrl: parseResult.data.target_url,
      eventTypes: parseResult.data.event_types,
      active: parseResult.data.active,
    });

    if (!subscription) {
      res.status(HTTP_STATUS.NOT_FOUND).json({
        success: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'Webhook subscription not found',
        },
      });
      return;
    }

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'webhook_subscription.updated',
      resourceType: 'webhook_subscription',
      resourceId: subscription.id,
      details: {
        target_url: subscription.target_url,
        event_types: subscription.event_types,
        active: subscription.active,
      },
      req,
    });

    res.json({
      success: true,
      data: { subscription },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to update webhook subscription';
    if (
      message.includes('Webhook target_url')
      || message.includes('Unsupported webhook event type')
      || message.includes('At least one webhook event type')
    ) {
      res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message,
        },
      });
      return;
    }

    console.error('Update developer webhook error:', error);
    sendInternalError(res, 'Failed to update webhook subscription');
  }
});

router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);
    const deleted = await WebhookService.deleteSubscription(req.workspaceId, String(req.params.id));

    if (!deleted) {
      res.status(HTTP_STATUS.NOT_FOUND).json({
        success: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'Webhook subscription not found',
        },
      });
      return;
    }

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'webhook_subscription.deleted',
      resourceType: 'webhook_subscription',
      resourceId: String(req.params.id),
      details: {},
      req,
    });

    res.json({
      success: true,
      data: {},
    });
  } catch (error) {
    console.error('Delete developer webhook error:', error);
    sendInternalError(res, 'Failed to delete webhook subscription');
  }
});

router.get('/deliveries', async (req: Request, res: Response): Promise<void> => {
  const parseResult = deliveriesQuerySchema.safeParse(req.query);
  if (!parseResult.success) {
    res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Invalid request',
        details: parseResult.error.flatten(),
      },
    });
    return;
  }

  try {
    assertAuthContext(req);
    const deliveries = await WebhookService.listDeliveries(
      req.workspaceId,
      parseResult.data.limit,
      parseResult.data.status
    );

    res.json({
      success: true,
      data: { deliveries },
    });
  } catch (error) {
    console.error('List developer webhook deliveries error:', error);
    sendInternalError(res, 'Failed to list webhook deliveries');
  }
});

router.post('/deliveries/:id/replay', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);
    const delivery = await WebhookService.replayDelivery(req.workspaceId, String(req.params.id));

    if (!delivery) {
      res.status(HTTP_STATUS.NOT_FOUND).json({
        success: false,
        error: {
          code: ERROR_CODES.NOT_FOUND,
          message: 'Replayable webhook delivery not found',
        },
      });
      return;
    }

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'webhook_delivery.replayed',
      resourceType: 'webhook_delivery',
      resourceId: delivery.id,
      details: {
        webhook_subscription_id: delivery.webhook_subscription_id,
        status: delivery.status,
        response_status: delivery.response_status,
      },
      req,
    });

    res.json({
      success: true,
      data: { delivery },
    });
  } catch (error) {
    console.error('Replay developer webhook delivery error:', error);
    sendInternalError(res, 'Failed to replay webhook delivery');
  }
});

function rejectLegacyApiTokenAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    res.status(HTTP_STATUS.UNAUTHORIZED).json({
      success: false,
      error: {
        code: ERROR_CODES.UNAUTHORIZED,
        message: 'Webhook management requires session authentication',
      },
    });
    return;
  }

  next();
}

function rejectApiTokenAuth(req: Request, res: Response, next: NextFunction): void {
  if (req.isApiToken) {
    res.status(HTTP_STATUS.UNAUTHORIZED).json({
      success: false,
      error: {
        code: ERROR_CODES.UNAUTHORIZED,
        message: 'Webhook management requires session authentication',
      },
    });
    return;
  }

  next();
}

function sendInternalError(res: Response, message: string): void {
  res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
    success: false,
    error: {
      code: ERROR_CODES.INTERNAL_ERROR,
      message,
    },
  });
}

export default router;
