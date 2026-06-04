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
import { generateAccessToken, hashOAuthToken } from '../services/oauth-flow.js';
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

const listPublicApiAuditLogsSchema = z.object({
  app_id: z.string().uuid().optional(),
  route: z.string().trim().min(1).max(200).optional(),
  scope: z.string().trim().min(1).max(100).optional(),
  status: z.coerce.number().int().min(100).max(599).optional(),
  request_id: z.string().trim().min(1).max(200).optional(),
  min_latency_ms: z.coerce.number().min(0).optional(),
  max_latency_ms: z.coerce.number().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  cursor: z.string().trim().min(1).optional(),
});

router.use(rejectLegacyApiTokenAuth);
router.use(authMiddleware);
router.use(rejectApiTokenAuth);
router.use(workspaceAdminMiddleware);

// GET /api/developer/oauth-apps/scopes - List public OAuth scopes exposed to developer portal
router.get('/scopes', async (req: Request, res: Response): Promise<void> => {
  try {
    assertAuthContext(req);

    res.json({
      success: true,
      data: {
        scopes: scopeRegistry.list(),
      },
    });
  } catch (error) {
    console.error('List developer OAuth scopes error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to list public OAuth scopes',
      },
    });
  }
});

// GET /api/developer/oauth-apps/audit-logs - Query public API call history for this workspace
router.get('/audit-logs', async (req: Request, res: Response): Promise<void> => {
  const parseResult = listPublicApiAuditLogsSchema.safeParse(req.query);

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

  let cursor: { createdAt: string; id: string } | null = null;
  if (parseResult.data.cursor) {
    cursor = decodeAuditCursor(parseResult.data.cursor);
    if (!cursor) {
      res.status(HTTP_STATUS.BAD_REQUEST).json({
        success: false,
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message: 'Invalid cursor',
        },
      });
      return;
    }
  }

  try {
    assertAuthContext(req);

    const filters = parseResult.data;
    const whereClauses = ['logs.workspace_id = $1'];
    const params: unknown[] = [req.workspaceId];

    if (filters.app_id) {
      params.push(filters.app_id);
      whereClauses.push(`logs.oauth_app_id = $${params.length}`);
    }
    if (filters.route) {
      params.push(`%${escapeLike(filters.route)}%`);
      whereClauses.push(`logs.route ILIKE $${params.length} ESCAPE '\\'`);
    }
    if (filters.scope) {
      params.push(filters.scope);
      whereClauses.push(`logs.required_scope = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      whereClauses.push(`logs.status_code = $${params.length}`);
    }
    if (filters.request_id) {
      params.push(filters.request_id);
      whereClauses.push(`logs.request_id = $${params.length}`);
    }
    if (filters.min_latency_ms !== undefined) {
      params.push(filters.min_latency_ms);
      whereClauses.push(`logs.latency_ms >= $${params.length}`);
    }
    if (filters.max_latency_ms !== undefined) {
      params.push(filters.max_latency_ms);
      whereClauses.push(`logs.latency_ms <= $${params.length}`);
    }
    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      whereClauses.push(`(logs.created_at, logs.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }

    params.push(filters.limit + 1);

    const result = await pool.query(
      `SELECT
         logs.id,
         logs.workspace_id,
         logs.oauth_app_id,
         COALESCE(apps.client_id, logs.client_id) AS client_id,
         apps.name AS app_name,
         logs.user_id,
         users.email AS user_email,
         logs.method,
         logs.route,
         logs.required_scope,
         logs.status_code,
         logs.latency_ms,
         logs.request_id,
         logs.created_at
       FROM public_api_audit_logs logs
       LEFT JOIN oauth_apps apps
         ON apps.id = logs.oauth_app_id AND apps.workspace_id = logs.workspace_id
       LEFT JOIN users
         ON users.id = logs.user_id
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY logs.created_at DESC, logs.id DESC
       LIMIT $${params.length}`,
      params
    );

    const rows = result.rows.slice(0, filters.limit);
    const nextRow = result.rows.length > filters.limit ? rows[rows.length - 1] : null;

    res.json({
      success: true,
      data: {
        logs: rows.map(row => ({
          id: row.id,
          workspace_id: row.workspace_id,
          oauth_app_id: row.oauth_app_id,
          app_name: row.app_name,
          client_id: row.client_id,
          user_id: row.user_id,
          user_email: row.user_email,
          method: row.method,
          route: row.route,
          scope: row.required_scope,
          status: row.status_code,
          latency_ms: row.latency_ms,
          request_id: row.request_id,
          created_at: row.created_at,
        })),
        next_cursor: nextRow ? encodeAuditCursor(nextRow.created_at, nextRow.id) : null,
      },
    });
  } catch (error) {
    console.error('List public API audit logs error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to list public API audit logs',
      },
    });
  }
});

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

// POST /api/developer/oauth-apps/:id/dogfood-token - Mint a short-lived app-scoped token for portal public API dogfooding
router.post('/:id/dogfood-token', async (req: Request, res: Response): Promise<void> => {
  const appId = String(req.params.id);

  try {
    assertAuthContext(req);
    assertUserContext(req);

    const appResult = await pool.query<{
      id: string;
      name: string;
      client_id: string;
      requested_scopes: string[];
    }>(
      `SELECT id, name, client_id, requested_scopes
       FROM oauth_apps
       WHERE id = $1 AND workspace_id = $2 AND revoked_at IS NULL`,
      [appId, req.workspaceId]
    );
    const app = appResult.rows[0];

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
          message: 'OAuth app must request webhooks:manage to dogfood webhook operations',
        },
      });
      return;
    }

    const accessToken = generateAccessToken();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const scopes = ['webhooks:manage'];

    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (token_hash, oauth_app_id, client_id, user_id, workspace_id, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [hashOAuthToken(accessToken), app.id, app.client_id, req.userId, req.workspaceId, scopes, expiresAt]
    );

    await logAuditEvent({
      workspaceId: req.workspaceId,
      actorUserId: req.userId,
      action: 'oauth_app.dogfood_token_issued',
      resourceType: 'oauth_app',
      resourceId: app.id,
      details: { name: app.name, client_id: app.client_id, scopes },
      req,
    });

    res.json({
      success: true,
      data: {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_at: expiresAt.toISOString(),
        scopes,
      },
    });
  } catch (error) {
    console.error('Issue OAuth app dogfood token error:', error);
    res.status(HTTP_STATUS.INTERNAL_SERVER_ERROR).json({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to issue public API dogfood token',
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

function encodeAuditCursor(createdAt: string | Date, id: string): string {
  return Buffer.from(JSON.stringify({
    created_at: createdAt instanceof Date ? createdAt.toISOString() : new Date(createdAt).toISOString(),
    id,
  }), 'utf8').toString('base64url');
}

function decodeAuditCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      created_at?: unknown;
      id?: unknown;
    };
    if (typeof parsed.created_at !== 'string' || typeof parsed.id !== 'string' || !isUuid(parsed.id)) {
      return null;
    }
    const createdAt = new Date(parsed.created_at);
    if (Number.isNaN(createdAt.getTime())) {
      return null;
    }
    return { createdAt: createdAt.toISOString(), id: parsed.id };
  } catch {
    return null;
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export default router;
