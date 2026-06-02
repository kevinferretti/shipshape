import express, { Request, Response, NextFunction } from 'express';
import cookie from 'cookie';
import { z } from 'zod';
import { ApiError } from '../../platform/api-errors/ApiError.js';
import { publicErrorMiddleware } from '../../platform/api-errors/publicErrorMiddleware.js';
import {
  oauthBearerMiddleware,
  type PublicAuthenticatedRequest,
} from '../../platform/auth/oauthBearer.js';
import {
  generatePublicOpenApiDocument,
  PublicOpenApiResponseSchema,
} from '../../platform/openapi/generatePublicOpenApi.js';
import { publicRouteRegistry } from '../../platform/openapi/publicRegistry.js';
import { definePublicRoute } from '../../platform/openapi/publicRoute.js';
import { validatePublicRequest } from '../../platform/api-errors/validatePublicRequest.js';
import { requireScope } from '../../platform/scopes/requireScope.js';
import { decodeStableDocumentCursor, encodeStableDocumentCursor } from '../../platform/pagination/cursor.js';
import { DocumentService } from '../../services/documents.js';

const router = express.Router();

export function rejectLegacyPublicAuth(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  const hasLegacyApiToken = typeof authHeader === 'string' && authHeader.startsWith('Bearer ship_');
  const hasAuthorizationHeader = typeof authHeader === 'string' && authHeader.length > 0;
  const hasSessionCookie =
    typeof req.cookies?.session_id === 'string' || hasRawSessionCookie(req.headers.cookie);

  if (!hasLegacyApiToken && (!hasSessionCookie || hasAuthorizationHeader)) {
    next();
    return;
  }

  next(new ApiError('unauthorized', 'Public API requires OAuth bearer authentication'));
}

function hasRawSessionCookie(cookieHeader: Request['headers']['cookie']): boolean {
  if (typeof cookieHeader !== 'string') {
    return false;
  }

  return typeof cookie.parse(cookieHeader).session_id === 'string';
}

export const publicOpenApiRoute = definePublicRoute({
  method: 'GET',
  path: '/openapi.json',
  operationId: 'get_public_openapi',
  summary: 'Get public OpenAPI document',
  description: 'Returns the OpenAPI 3.1 contract for the public Ship API.',
  tags: ['Metadata'],
  requiredScope: null,
  authRequired: false,
  schemas: {
    response: PublicOpenApiResponseSchema,
  },
  errorResponses: [
    {
      status: 500,
      code: 'server_error',
      description: 'OpenAPI document generation failed',
    },
  ],
  paginated: false,
});

router.use(rejectLegacyPublicAuth);

router.get(publicOpenApiRoute.path, (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(generatePublicOpenApiDocument(publicRouteRegistry.list()));
});

export const PublicMeResponseSchema = z.object({
  app: z.object({
    id: z.string().uuid(),
    clientId: z.string(),
    name: z.string(),
  }),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().email(),
    name: z.string(),
  }),
  workspace: z.object({
    id: z.string().uuid(),
    name: z.string(),
    role: z.string(),
  }),
  scopes: z.array(z.string()),
  token_id: z.string().uuid(),
  request_id: z.string(),
});

export const publicMeRoute = definePublicRoute({
  method: 'GET',
  path: '/me',
  operationId: 'get_public_me',
  summary: 'Get OAuth-authenticated user context',
  description: 'Returns the app, user, workspace, token, request, and granted scope context for the current OAuth access token.',
  tags: ['Identity'],
  requiredScope: null,
  authRequired: true,
  schemas: {
    response: PublicMeResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 401,
      code: 'malformed_bearer',
      description: 'OAuth bearer token is malformed',
    },
    {
      status: 401,
      code: 'invalid_token',
      description: 'OAuth bearer token is invalid',
    },
    {
      status: 401,
      code: 'token_expired',
      description: 'OAuth bearer token is expired',
    },
    {
      status: 401,
      code: 'revoked_app',
      description: 'OAuth app has been revoked',
    },
    {
      status: 401,
      code: 'membership_invalid',
      description: 'Workspace membership is no longer valid',
    },
  ],
  paginated: false,
});

router.get(publicMeRoute.path, oauthBearerMiddleware, (req, res) => {
  const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
  if (!publicAuth) {
    throw new Error('Public auth context missing after OAuth bearer middleware');
  }

  res.json({
    app: publicAuth.app,
    user: publicAuth.user,
    workspace: publicAuth.workspace,
    scopes: publicAuth.scopes,
    token_id: publicAuth.tokenId,
    request_id: publicAuth.requestId,
  });
});

const PublicDocumentIdParamsSchema = z.object({
  id: z.string().uuid(),
});

const PublicDocumentsQuerySchema = z.object({
  limit: z.preprocess(
    (value) => value === undefined ? undefined : Number(value),
    z.number().int().min(1).max(100).optional().default(50)
  ),
  cursor: z.string().min(1).optional(),
});

const PublicDocumentContentSchema = z.unknown().nullable();

export const PublicDocumentSchema = z.object({
  id: z.string().uuid(),
  document_type: z.literal('wiki'),
  title: z.string(),
  parent_id: z.string().uuid().nullable(),
  content: PublicDocumentContentSchema,
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

export const PublicDocumentsListResponseSchema = z.object({
  data: z.array(PublicDocumentSchema),
  next_cursor: z.string().nullable(),
});

export const CreatePublicDocumentBodySchema = z.object({
  title: z.string().min(1).max(255).optional().default('Untitled'),
  parent_id: z.string().uuid().nullable().optional(),
  content: z.unknown().optional(),
});

export const publicDocumentsListRoute = definePublicRoute({
  method: 'GET',
  path: '/documents',
  operationId: 'list_public_documents',
  summary: 'List public documents',
  description: 'Lists active workspace-visible wiki documents visible through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:read',
  authRequired: true,
  schemas: {
    query: PublicDocumentsQuerySchema,
    response: PublicDocumentsListResponseSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:read',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Query parameters are invalid',
    },
  ],
  paginated: true,
});

export const publicDocumentGetRoute = definePublicRoute({
  method: 'GET',
  path: '/documents/:id',
  operationId: 'get_public_document',
  summary: 'Get public document',
  description: 'Gets an active workspace-visible wiki document through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:read',
  authRequired: true,
  schemas: {
    params: PublicDocumentIdParamsSchema,
    response: PublicDocumentSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:read',
    },
    {
      status: 404,
      code: 'not_found',
      description: 'Document is not available through the public API',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Route parameters are invalid',
    },
  ],
  paginated: false,
});

export const publicDocumentCreateRoute = definePublicRoute({
  method: 'POST',
  path: '/documents',
  operationId: 'create_public_document',
  summary: 'Create public document',
  description: 'Creates a workspace-visible wiki document through the public API.',
  tags: ['Documents'],
  requiredScope: 'documents:write',
  authRequired: true,
  successStatus: 201,
  schemas: {
    body: CreatePublicDocumentBodySchema,
    response: PublicDocumentSchema,
  },
  errorResponses: [
    {
      status: 401,
      code: 'missing_bearer',
      description: 'OAuth bearer token is missing',
    },
    {
      status: 403,
      code: 'forbidden',
      description: 'OAuth token is missing documents:write',
    },
    {
      status: 400,
      code: 'validation_failed',
      description: 'Request body is invalid',
    },
  ],
  paginated: false,
});

router.get(
  publicDocumentsListRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:read'),
  validatePublicRequest(publicDocumentsListRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const query = req.query as unknown as z.infer<typeof PublicDocumentsQuerySchema>;
      const cursor = query.cursor ? decodeStableDocumentCursor(query.cursor) : undefined;
      const page = await DocumentService.listPublicWikiDocuments({
        workspaceId: publicAuth.workspace.id,
        limit: query.limit,
        cursor,
      });

      res.json({
        data: page.documents.map(toPublicDocumentDto),
        next_cursor: page.nextCursorSource ? encodeStableDocumentCursor(page.nextCursorSource) : null,
      });
    } catch (error) {
      next(error);
    }
  }
);

router.get(
  publicDocumentGetRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:read'),
  validatePublicRequest(publicDocumentGetRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const doc = await DocumentService.getVisibleDocument({
        id: String(req.params.id),
        userId: publicAuth.user.id,
        workspaceId: publicAuth.workspace.id,
      });

      if (!isPublicDocument(doc)) {
        next(new ApiError('not_found', 'Document not found'));
        return;
      }

      res.json(toPublicDocumentDto(doc));
    } catch (error) {
      next(error);
    }
  }
);

router.post(
  publicDocumentCreateRoute.path,
  oauthBearerMiddleware,
  requireScope('documents:write'),
  validatePublicRequest(publicDocumentCreateRoute.schemas ?? {}),
  async (req, res, next) => {
    try {
      const publicAuth = (req as PublicAuthenticatedRequest).publicAuth;
      if (!publicAuth) {
        throw new Error('Public auth context missing after OAuth bearer middleware');
      }

      const body = req.body as z.infer<typeof CreatePublicDocumentBodySchema>;
      const doc = await DocumentService.createWikiDocument({
        userId: publicAuth.user.id,
        workspaceId: publicAuth.workspace.id,
        title: body.title,
        parentId: body.parent_id,
        visibility: 'workspace',
        content: body.content,
      });

      res.status(201).json(toPublicDocumentDto(doc));
    } catch (error) {
      next(error);
    }
  }
);

export function publicRouteNotFound(_req: Request, _res: Response, next: NextFunction): void {
  next(new ApiError('not_found', 'Public API route not found'));
}

router.use(publicRouteNotFound);

router.use(publicErrorMiddleware);

export const publicV1Routes = publicRouteRegistry.list();

export default router;

function isPublicDocument(doc: any): boolean {
  return Boolean(doc)
    && doc.document_type === 'wiki'
    && doc.visibility === 'workspace'
    && doc.archived_at === null
    && doc.deleted_at === null;
}

function toPublicDocumentDto(doc: any): z.infer<typeof PublicDocumentSchema> {
  return {
    id: doc.id,
    document_type: 'wiki',
    title: doc.title,
    parent_id: doc.parent_id ?? null,
    content: doc.content ?? null,
    created_at: new Date(doc.created_at).toISOString(),
    updated_at: new Date(doc.updated_at).toISOString(),
  };
}
