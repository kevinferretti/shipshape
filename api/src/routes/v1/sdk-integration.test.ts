import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { ShipApiError, ShipAuthError, ShipClient } from '@ship/sdk';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';

describe('public v1 SDK integration', () => {
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_sdk_${testRunId}`;
  const clientSecret = `ship_oas_sdk_${testRunId}`;
  const readWriteToken = `pf_at_sdk_all_${testRunId}`;
  const readToken = `pf_at_sdk_read_${testRunId}`;
  const issueWriteToken = `pf_at_sdk_issue_write_${testRunId}`;

  let server: http.Server;
  let baseUrl: string;
  let workspaceId: string;
  let userId: string;
  let assigneeId: string;
  let existingDocId: string;
  let issueId: string;

  beforeAll(async () => {
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Test server did not bind to a TCP port');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`SDK Workspace ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const user = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'SDK User')
       RETURNING id`,
      [`sdk-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
    );
    userId = user.rows[0].id;

    const assignee = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'SDK Assignee')
       RETURNING id`,
      [`sdk-assignee-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
    );
    assigneeId = assignee.rows[0].id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, userId, assigneeId]
    );

    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'SDK App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['documents:read', 'documents:write', 'issues:write'],
      ]
    );

    await issueToken(readWriteToken, ['documents:read', 'documents:write']);
    await issueToken(readToken, ['documents:read']);
    await issueToken(issueWriteToken, ['issues:write']);

    const doc = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, content, properties, visibility,
         created_by, created_at, updated_at
       )
       VALUES ($1, 'wiki', 'SDK existing', $2, $3, 'workspace', $4, NOW(), NOW())
       RETURNING id`,
      [
        workspaceId,
        JSON.stringify({ type: 'doc', content: [{ type: 'paragraph' }] }),
        JSON.stringify({ state: 'internal', plan_approval: { status: 'approved' } }),
        userId,
      ]
    );
    existingDocId = doc.rows[0].id;

    const issue = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility,
         created_by, created_at, updated_at
       )
       VALUES ($1, 'issue', 'SDK issue', $2, 'workspace', $3, NOW(), NOW())
       RETURNING id`,
      [
        workspaceId,
        JSON.stringify({ priority: 'high' }),
        userId,
      ]
    );
    issueId = issue.rows[0].id;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  it('supports new ShipClient({ token }).me() against a running server', async () => {
    const client = new ShipClient({ baseUrl, token: readWriteToken });

    await expect(client.me()).resolves.toMatchObject({
      app: {
        clientId,
        name: 'SDK App',
      },
      user: {
        email: `sdk-${testRunId}@ship.local`,
        name: 'SDK User',
      },
      workspace: {
        id: workspaceId,
        role: 'admin',
      },
      scopes: ['documents:read', 'documents:write'],
    });
  });

  it('supports documents list, get, and create against public document routes', async () => {
    const client = new ShipClient({ baseUrl, token: readWriteToken });

    const list = await client.documents.list({ limit: 10 });
    expect(list.data.some((doc) => doc.id === existingDocId && doc.title === 'SDK existing')).toBe(true);

    await expect(client.documents.get(existingDocId)).resolves.toMatchObject({
      id: existingDocId,
      title: 'SDK existing',
      document_type: 'wiki',
    });

    await expect(client.documents.create({
      title: 'SDK created',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    })).resolves.toMatchObject({
      title: 'SDK created',
      document_type: 'wiki',
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
    });
  });

  it('maps public ApiError responses into SDK typed errors', async () => {
    const client = new ShipClient({ baseUrl, token: readToken });

    expect.assertions(3);
    try {
      await client.documents.create({ title: 'No write scope' });
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ShipApiError);
      expect(error).toBeInstanceOf(ShipAuthError);
      expect(error).toMatchObject({
        kind: 'auth',
        code: 'forbidden',
        status: 403,
        details: { required_scope: 'documents:write' },
      });
    }
  });

  it('supports issue assignment against the public issue route', async () => {
    const client = new ShipClient({ baseUrl, token: issueWriteToken });

    await expect(client.issues.assign(issueId, { assignee_id: assigneeId })).resolves.toMatchObject({
      id: issueId,
      title: 'SDK issue',
      assignee_id: assigneeId,
    });
  });

  async function issueToken(token: string, scopes: string[]): Promise<void> {
    await pool.query<never>(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, workspace_id, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 hour')`,
      [hashOAuthToken(token), clientId, userId, workspaceId, scopes]
    );
  }
});
