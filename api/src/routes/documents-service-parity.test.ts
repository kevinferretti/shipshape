import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../db/client.js', () => ({
  pool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
}));

vi.mock('../middleware/auth.js', () => ({
  authMiddleware: vi.fn((req, _res, next) => {
    req.userId = '00000000-0000-4000-8000-000000000101';
    req.workspaceId = '00000000-0000-4000-8000-000000000102';
    next();
  }),
  assertAuthContext: (req: { userId?: string; workspaceId?: string }) => {
    if (!req.userId || !req.workspaceId) {
      throw new Error('Authenticated request is missing user or workspace context');
    }
  },
  assertUserContext: (req: { userId?: string }) => {
    if (!req.userId) {
      throw new Error('Authenticated request is missing user context');
    }
  },
}));

vi.mock('../middleware/visibility.js', () => ({
  isWorkspaceAdmin: vi.fn(),
}));

vi.mock('../collaboration/index.js', () => ({
  broadcastToUser: vi.fn(),
  handleDocumentConversion: vi.fn(),
  handleVisibilityChange: vi.fn(),
  invalidateDocumentCache: vi.fn(),
}));

vi.mock('../services/documents.js', () => ({
  DocumentService: {
    createDocument: vi.fn(),
    createWikiDocument: vi.fn(),
    getDocumentAccess: vi.fn(),
    getVisibleDocument: vi.fn(),
    listVisibleDocuments: vi.fn(),
  },
}));

import { pool } from '../db/client.js';
import { DocumentService } from '../services/documents.js';
import documentsRouter from './documents.js';

describe('Documents route service parity', () => {
  const userId = '00000000-0000-4000-8000-000000000101';
  const workspaceId = '00000000-0000-4000-8000-000000000102';
  const parentId = '00000000-0000-4000-8000-000000000103';
  const documentId = '00000000-0000-4000-8000-000000000104';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes GET /api/documents through DocumentService.listVisibleDocuments', async () => {
    const documents = [{
      id: documentId,
      title: 'Visible wiki',
      document_type: 'wiki',
      parent_id: null,
    }];
    vi.mocked(DocumentService.listVisibleDocuments).mockResolvedValue(documents);

    const res = await dispatchRoute('GET', '/', {
      query: { type: 'wiki', parent_id: 'null' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(documents);
    expect(DocumentService.listVisibleDocuments).toHaveBeenCalledWith({
      userId,
      workspaceId,
      type: 'wiki',
      parentIdProvided: true,
      parentId: null,
    });
  });

  it('routes GET /api/documents/:id through DocumentService.getVisibleDocument', async () => {
    const document = {
      id: documentId,
      title: 'Visible wiki',
      document_type: 'wiki',
      properties: { state: 'draft', color: '#00ff00' },
    };
    vi.mocked(DocumentService.getVisibleDocument).mockResolvedValue(document);
    vi.mocked(pool.query).mockResolvedValue({ rows: [] } as never);

    const res = await dispatchRoute('GET', `/${documentId}`);

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({
      id: documentId,
      title: 'Visible wiki',
      document_type: 'wiki',
      state: 'draft',
      color: '#00ff00',
      belongs_to: [],
    }));
    expect(DocumentService.getVisibleDocument).toHaveBeenCalledWith({
      id: documentId,
      userId,
      workspaceId,
      includeArchived: true,
    });
  });

  it('preserves GET /api/documents/:id 404 behavior when the service returns no document', async () => {
    vi.mocked(DocumentService.getVisibleDocument).mockResolvedValue(null);

    const res = await dispatchRoute('GET', `/${documentId}`);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Document not found' });
    expect(DocumentService.getVisibleDocument).toHaveBeenCalledWith({
      id: documentId,
      userId,
      workspaceId,
      includeArchived: true,
    });
  });

  it('routes POST /api/documents wiki creation through DocumentService.createWikiDocument', async () => {
    const newDocument = {
      id: documentId,
      title: 'New wiki',
      document_type: 'wiki',
      parent_id: parentId,
    };
    vi.mocked(DocumentService.createWikiDocument).mockResolvedValue(newDocument);

    const res = await dispatchRoute('POST', '/', {
      body: {
        title: 'New wiki',
        document_type: 'wiki',
        parent_id: parentId,
        properties: { color: '#00ff00' },
        visibility: 'private',
        content: { type: 'doc', content: [] },
        belongs_to: [{ id: parentId, type: 'parent' }],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual(newDocument);
    expect(DocumentService.createWikiDocument).toHaveBeenCalledWith({
      userId,
      workspaceId,
      title: 'New wiki',
      parentId,
      programId: undefined,
      sprintId: undefined,
      properties: { color: '#00ff00' },
      visibility: 'private',
      content: { type: 'doc', content: [] },
      belongsTo: [{ id: parentId, type: 'parent' }],
    });
  });

  it('routes POST /api/documents non-wiki creation through DocumentService.createDocument', async () => {
    const newDocument = {
      id: documentId,
      title: 'New issue',
      document_type: 'issue',
    };
    vi.mocked(DocumentService.createDocument).mockResolvedValue(newDocument);

    const res = await dispatchRoute('POST', '/', {
      body: {
        title: 'New issue',
        document_type: 'issue',
        properties: { state: 'backlog' },
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual(newDocument);
    expect(DocumentService.createDocument).toHaveBeenCalledWith({
      userId,
      workspaceId,
      title: 'New issue',
      parentId: undefined,
      programId: undefined,
      sprintId: undefined,
      properties: { state: 'backlog' },
      visibility: undefined,
      content: undefined,
      belongsTo: undefined,
      documentType: 'issue',
    });
  });
});

type RouteResult = {
  body: unknown;
  headers: Record<string, string>;
  statusCode: number;
};

type Routable = {
  handle: (req: never, res: never, next: (err?: unknown) => void) => void;
};

function dispatchRoute(
  method: string,
  path: string,
  options: { body?: unknown; query?: Record<string, string> } = {}
): Promise<RouteResult> {
  return new Promise((resolve, reject) => {
    const query = new URLSearchParams(options.query).toString();
    const url = query ? `${path}?${query}` : path;
    const req = {
      body: options.body,
      headers: {},
      method,
      originalUrl: `/api/documents${url}`,
      query: options.query || {},
      url,
    };
    const result: RouteResult = {
      body: undefined,
      headers: {},
      statusCode: 200,
    };
    const res = {
      status(code: number) {
        result.statusCode = code;
        return this;
      },
      json(body: unknown) {
        result.body = body;
        resolve(result);
        return this;
      },
      set(name: string, value: string) {
        result.headers[name] = value;
        return this;
      },
      redirect(statusOrUrl: number | string, maybeUrl?: string) {
        if (typeof statusOrUrl === 'number') {
          result.statusCode = statusOrUrl;
          result.headers.Location = maybeUrl || '';
        } else {
          result.statusCode = 302;
          result.headers.Location = statusOrUrl;
        }
        resolve(result);
        return this;
      },
    };

    (documentsRouter as unknown as Routable).handle(req as never, res as never, (err: unknown) => {
      if (err) {
        reject(err);
        return;
      }
      reject(new Error(`No route handled ${method} ${url}`));
    });
  });
}
