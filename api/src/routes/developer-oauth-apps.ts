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
import { logAuditEvent } from '../services/audit.js';
import {
  generateOAuthClientId,
  generateOAuthClientSecret,
  normalizeRedirectUris,
} from '../services/oauth-apps.js';
import { scopeRegistry } from '../platform/scopes/ScopeRegistry.js';

const router: RouterType = Router();

const createOAuthAppSchema = z.object({
  name: z.string().trim().min(1).max(100),
  client_type: z.enum(['confidential', 'public']).optional().default('confidential'),
  redirect_uris: z.array(z.string().trim().min(1)).min(1).max(20),
  requested_scopes: z.array(z.string().trim().min(1).max(100)).max(50).optional().default([])
    .superRefine((scopes, ctx) => {
      for (const scope of scopeRegistry.unregistered(scopes)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Unknown public scope: ${scope}`,
        });
      }
    }),
});

router.use(rejectLegacyApiTokenAuth);
router.use(authMiddleware);
router.use(rejectApiTokenAuth);
router.use(workspaceAdminMiddleware);

// GET /api/developer/oauth-apps - List workspace OAuth apps without secrets
router.get('/', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);
    const result = await pool.query(
      `SELECT id, name, client_id, client_type, redirect_uris, requested_scopes, revoked_at, created_at, updated_at
       FROM oauth_apps
       WHERE workspace_id = $1
       ORDER BY created_at DESC`,
      [req.workspaceId]
    );

    res.json({
      success: true,
      data: {
        apps: result.rows.map(row => ({
          id: row.id,
          name: row.name,
          client_id: row.client_id,
          client_type: row.client_type,
          redirect_uris: row.redirect_uris,
          requested_scopes: row.requested_scopes,
          revoked_at: row.revoked_at,
          created_at: row.created_at,
          updated_at: row.updated_at,
        })),
      },
    });
  } catch (error) {
    console.error('List OAuth apps error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to list OAuth apps',
      },
    });
  }
});

// POST /api/developer/oauth-apps - Create OAuth app and return one-time secret
router.post('/', async (req: Request, res: Response): Promise<void> => {
  const parseResult = createOAuthAppSchema.safeParse(req.body);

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

  let redirectUris: string[];

  try {
    redirectUris = normalizeRedirectUris(parseResult.data.redirect_uris);
  } catch (error) {
    res.status(HTTP_STATUS.BAD_REQUEST).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: error instanceof Error ? error.message : 'Invalid redirect URI',
      },
    });
    return;
  }

  try {
    assertAuthContext(req);
    const clientId = generateOAuthClientId();
    const clientType = parseResult.data.client_type;
    const generatedSecret = clientType === 'confidential' ? generateOAuthClientSecret() : null;

    const result = await pool.query(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         client_type, redirect_uris, requested_scopes
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id, name, client_id, client_type, redirect_uris, requested_scopes, revoked_at, created_at, updated_at`,
      [
        req.workspaceId,
        req.userId,
        parseResult.data.name,
        clientId,
        generatedSecret?.secretHash ?? null,
        clientType,
        redirectUris,
        parseResult.data.requested_scopes,
      ]
    );

    const app = result.rows[0];

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'oauth_app.created',
      resourceType: 'oauth_app',
      resourceId: app.id,
      details: { name: app.name, client_id: app.client_id },
      req,
    });

    res.status(HTTP_STATUS.CREATED).json({
      success: true,
      data: {
        app: {
          id: app.id,
          name: app.name,
          client_id: app.client_id,
          client_type: app.client_type,
          ...(generatedSecret ? { client_secret: generatedSecret.rawSecret } : {}),
          redirect_uris: app.redirect_uris,
          requested_scopes: app.requested_scopes,
          revoked_at: app.revoked_at,
          created_at: app.created_at,
          updated_at: app.updated_at,
          ...(generatedSecret
            ? { warning: 'Save this client secret now. It will not be shown again.' }
            : {}),
        },
      },
    });
  } catch (error) {
    console.error('Create OAuth app error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to create OAuth app',
      },
    });
  }
});

// POST /api/developer/oauth-apps/:id/rotate-secret - Rotate and return one-time secret
router.post('/:id/rotate-secret', async (req: Request, res: Response): Promise<void> => {
  const appId = String(req.params.id);

  try {
    assertAuthContext(req);
    assertUserContext(req);

    const client = await pool.connect();

    try {
      await client.query<never>('BEGIN');
      const existingResult = await client.query(
        `SELECT id, name, client_id, client_secret_hash, client_type
         FROM oauth_apps
         WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL
         FOR UPDATE`,
        [appId, req.workspaceId]
      );
      const existingApp = existingResult.rows[0];

      if (!existingApp) {
        await client.query<never>('ROLLBACK');
        res.status(HTTP_STATUS.NOT_FOUND).json({
          success: false,
          error: {
            code: ERROR_CODES.NOT_FOUND,
            message: 'OAuth app not found',
          },
        });
        return;
      }

      if (existingApp.client_type !== 'confidential') {
        await client.query<never>('ROLLBACK');
        res.status(HTTP_STATUS.BAD_REQUEST).json({
          success: false,
          error: {
            code: ERROR_CODES.VALIDATION_ERROR,
            message: 'Public OAuth apps do not have client secrets to rotate',
          },
        });
        return;
      }

      const { rawSecret, secretHash } = generateOAuthClientSecret();

      await client.query<never>(
        `INSERT INTO oauth_app_secret_rotations (
           oauth_app_id, rotated_by_user_id, previous_client_secret_hash
         )
         VALUES ($1, $2, $3)`,
        [appId, req.userId, existingApp.client_secret_hash]
      );
      const updatedResult = await client.query(
        `UPDATE oauth_apps
         SET client_secret_hash = $1, updated_at = NOW()
         WHERE id = $2 AND workspace_id = $3 AND revoked_at IS NULL
         RETURNING id, name, client_id, client_type, redirect_uris, requested_scopes, revoked_at, created_at, updated_at`,
        [secretHash, appId, req.workspaceId]
      );
      await client.query<never>('COMMIT');

      const app = updatedResult.rows[0];

      await logAuditEvent({
        workspaceId: req.workspaceId,
        actorUserId: req.userId,
        action: 'oauth_app.secret_rotated',
        resourceType: 'oauth_app',
        resourceId: appId,
        details: { name: app.name, client_id: app.client_id },
        req,
      });

      res.json({
        success: true,
        data: {
          app: {
            id: app.id,
            name: app.name,
            client_id: app.client_id,
            client_type: app.client_type,
            client_secret: rawSecret,
            redirect_uris: app.redirect_uris,
            requested_scopes: app.requested_scopes,
            revoked_at: app.revoked_at,
            created_at: app.created_at,
            updated_at: app.updated_at,
            warning: 'Save this client secret now. It will not be shown again.',
          },
        },
      });
    } catch (error) {
      await client.query<never>('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('Rotate OAuth app secret error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to rotate OAuth app secret',
      },
    });
  }
});

export function rejectLegacyApiTokenAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;

  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    res.status(HTTP_STATUS.UNAUTHORIZED).json({
      success: false,
      error: {
        code: ERROR_CODES.UNAUTHORIZED,
        message: 'OAuth app management requires session authentication',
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
        message: 'OAuth app management requires session authentication',
      },
    });
    return;
  }

  next();
}

export default router;
