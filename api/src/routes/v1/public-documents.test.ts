import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { DocumentService } from '../../services/documents.js';
import type { IEventBus } from '../../platform/events/IEventBus.js';
import type { PlatformEvent } from '../../platform/events/EventRegistry.js';

describe('public v1 documents API', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_docs_${testRunId}`;
  const clientSecret = `ship_oas_docs_${testRunId}`;
  const readToken = `pf_at_docs_read_${testRunId}`;
  const writeToken = `pf_at_docs_write_${testRunId}`;
  const noScopeToken = `pf_at_docs_none_${testRunId}`;
  const readWriteToken = `pf_at_docs_all_${testRunId}`;
  const internalSessionId = `public-docs-session-${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let firstDocId: string;
  let secondDocId: string;

  afterEach(() => {
    DocumentService.resetEventBusForTesting();
  });

  beforeAll(async () => {
    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Public Docs ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const user = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Public Docs User')
       RETURNING id`,
      [`public-docs-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
    );
    userId = user.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [workspaceId, userId]
    );

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'Public Docs App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['documents:read', 'documents:write'],
      ]
    );

    await issueToken(readToken, ['documents:read']);
    await issueToken(writeToken, ['documents:write']);
    await issueToken(noScopeToken, []);
    await issueToken(readWriteToken, ['documents:read', 'documents:write']);

    await pool.query<never>(
      `INSERT INTO sessions (id, user_id, workspace_id, expires_at, last_activity, user_agent, ip_address)
       VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes', NOW(), 'test', '127.0.0.1')`,
      [internalSessionId, userId, workspaceId]
    );

    const docs = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, content, properties, visibility,
         created_by, created_at, updated_at
       )
       VALUES
         ($1, 'wiki', 'Public older', $2, $3, 'workspace', $4, '2026-01-02T00:00:00.123400Z', '2026-01-02T00:00:00.123400Z'),
         ($1, 'wiki', 'Public newer', $2, $3, 'workspace', $4, '2026-01-02T00:00:00.123456Z', '2026-01-02T00:00:00.123456Z'),
         ($1, 'wiki', 'Private document', $2, $3, 'private', $4, '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z'),
         ($1, 'issue', 'Workspace issue', $2, $3, 'workspace', $4, '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z')
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }),
        JSON.stringify({ state: 'internal', plan_approval: { status: 'approved' } }),
        userId,
      ]
    );

    firstDocId = docs.rows.find((doc) => doc.title === 'Public newer').id;
    secondDocId = docs.rows.find((doc) => doc.title === 'Public older').id;
  });

  it('requires documents:read for list and names the missing scope', async () => {
    const response = await request(app)
      .get('/api/v1/documents')
      .set('Authorization', `Bearer ${noScopeToken}`)
      .set('x-request-id', 'req_public_docs_missing_read');

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      code: 'forbidden',
      message: 'Missing required scope: documents:read',
      details: { required_scope: 'documents:read' },
      request_id: 'req_public_docs_missing_read',
    });
  });

  it('lists only workspace-visible wiki documents with redacted DTO fields', async () => {
    const response = await request(app)
      .get('/api/v1/documents')
      .query({ limit: 10 })
      .set('Authorization', `Bearer ${readToken}`)
      .set('x-request-id', 'req_public_docs_list');

    expect(response.status).toBe(200);
    expect(response.body.next_cursor).toBeNull();
    expect(response.body.data.map((doc: { title: string }) => doc.title)).toEqual([
      'Public newer',
      'Public older',
    ]);
    expect(response.body.data[0]).toEqual({
      id: firstDocId,
      document_type: 'wiki',
      title: 'Public newer',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      created_at: '2026-01-02T00:00:00.123Z',
      updated_at: '2026-01-02T00:00:00.123Z',
    });
    expect(response.body.data[0]).not.toHaveProperty('properties');
    expect(response.body.data[0]).not.toHaveProperty('visibility');
    expect(response.body.data[0]).not.toHaveProperty('yjs_state');
    expect(response.body.data[0]).not.toHaveProperty('workspace_id');
  });

  it('gets public documents and hides private or non-wiki documents', async () => {
    const visible = await request(app)
      .get(`/api/v1/documents/${firstDocId}`)
      .set('Authorization', `Bearer ${readToken}`);

    expect(visible.status).toBe(200);
    expect(visible.body.title).toBe('Public newer');

    const privateDoc = await pool.query(
      `SELECT id FROM documents WHERE title = 'Private document' AND workspace_id = $1`,
      [workspaceId]
    );
    const hidden = await request(app)
      .get(`/api/v1/documents/${privateDoc.rows[0].id}`)
      .set('Authorization', `Bearer ${readToken}`);

    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe('not_found');
  });

  it('creates workspace-visible wiki documents through the shared document service path', async () => {
    const eventBus = new CapturingEventBus();
    DocumentService.setEventBusForTesting(eventBus);

    const response = await request(app)
      .post('/api/v1/documents')
      .set('Authorization', `Bearer ${readWriteToken}`)
      .send({
        title: 'Created by public API',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] },
      });

    expect(response.status).toBe(201);
    expect(response.body).toEqual(expect.objectContaining({
      id: expect.any(String),
      document_type: 'wiki',
      title: 'Created by public API',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello' }] }] },
    }));
    expect(response.body).not.toHaveProperty('properties');
    expect(response.body).not.toHaveProperty('visibility');
    expect(response.body).not.toHaveProperty('parent_id');
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'document.created',
      schema_version: 1,
      data: {
        document: expect.objectContaining({
          id: response.body.id,
          workspace_id: workspaceId,
          document_type: 'wiki',
          title: 'Created by public API',
          visibility: 'workspace',
          created_by: userId,
        }),
      },
    }));

    const internal = await request(app)
      .get('/api/documents')
      .set('Cookie', `session_id=${internalSessionId}`)
      .query({ type: 'wiki' });

    expect(internal.status).toBe(200);
    expect(internal.body.some((doc: { id: string; visibility: string }) => (
      doc.id === response.body.id && doc.visibility === 'workspace'
    ))).toBe(true);

    await pool.query<never>(
      `UPDATE documents
       SET created_at = '2025-01-01T00:00:00.000Z', updated_at = '2025-01-01T00:00:00.000Z'
       WHERE id = $1`,
      [response.body.id]
    );
  });

  it('requires documents:write for create and names the missing scope', async () => {
    const response = await request(app)
      .post('/api/v1/documents')
      .set('Authorization', `Bearer ${readToken}`)
      .set('x-request-id', 'req_public_docs_missing_write')
      .send({ title: 'Should not create' });

    expect(response.status).toBe(403);
    expect(response.body.message).toBe('Missing required scope: documents:write');
    expect(response.body.details).toEqual({ required_scope: 'documents:write' });
  });

  it('rejects parent_id on public create', async () => {
    const response = await request(app)
      .post('/api/v1/documents')
      .set('Authorization', `Bearer ${readWriteToken}`)
      .send({
        title: 'Invalid public child',
        parent_id: firstDocId,
      });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('validation_failed');
  });

  it('rejects decoded cursors with invalid UUID ids', async () => {
    const invalidCursor = Buffer.from(JSON.stringify({
      id: 'not-a-uuid',
      timestamp: '2026-01-01T00:00:00.000Z',
    }), 'utf8').toString('base64url');

    const response = await request(app)
      .get('/api/v1/documents')
      .query({ cursor: invalidCursor })
      .set('Authorization', `Bearer ${readToken}`);

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('validation_failed');
  });

  it('paginates with an opaque cursor and remains stable when rows are deleted', async () => {
    const firstPage = await request(app)
      .get('/api/v1/documents')
      .query({ limit: 1 })
      .set('Authorization', `Bearer ${readToken}`);

    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(1);
    expect(firstPage.body.data[0].id).toBe(firstDocId);
    expect(firstPage.body.next_cursor).toEqual(expect.any(String));
    expect(JSON.parse(Buffer.from(firstPage.body.next_cursor, 'base64url').toString('utf8'))).toEqual({
      id: firstDocId,
      timestamp: '2026-01-02T00:00:00.123456Z',
    });

    await pool.query<never>('DELETE FROM documents WHERE id = $1', [firstDocId]);

    const secondPage = await request(app)
      .get('/api/v1/documents')
      .query({ limit: 1, cursor: firstPage.body.next_cursor })
      .set('Authorization', `Bearer ${readToken}`);

    expect(secondPage.status).toBe(200);
    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.data[0].id).toBe(secondDocId);
  });

  async function issueToken(token: string, scopes: string[]): Promise<void> {
    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, workspace_id, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour')`,
      [hashOAuthToken(token), clientId, userId, workspaceId, scopes]
    );
  }
});

class CapturingEventBus implements IEventBus {
  published: PlatformEvent[] = [];

  async publish<TEvent extends PlatformEvent>(event: TEvent): Promise<void> {
    this.published.push(event);
  }

  subscribe() {
    return { unsubscribe: vi.fn() };
  }

  subscribeAll() {
    return { unsubscribe: vi.fn() };
  }
}
