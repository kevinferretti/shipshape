import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { PublicIssueService } from '../../services/issues.js';
import type { IEventBus } from '../../platform/events/IEventBus.js';
import type { PlatformEvent } from '../../platform/events/EventRegistry.js';

describe('public v1 issues API', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_issues_${testRunId}`;
  const clientSecret = `ship_oas_issues_${testRunId}`;
  const readToken = `pf_at_issues_read_${testRunId}`;
  const writeToken = `pf_at_issues_write_${testRunId}`;
  const noScopeToken = `pf_at_issues_none_${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let assigneeId: string;
  let issueId: string;
  let assignedIssueId: string;
  let privateIssueId: string;

  afterEach(() => {
    PublicIssueService.resetEventBusForTesting();
  });

  beforeAll(async () => {
    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Public Issues ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const users = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES
         ($1, $3, 'Public Issues Actor'),
         ($2, $3, 'Public Issues Assignee')
       RETURNING id, email`,
      [
        `public-issues-actor-${testRunId}@ship.local`,
        `public-issues-assignee-${testRunId}@ship.local`,
        await bcrypt.hash('password', 10),
      ]
    );
    userId = users.rows.find((user) => user.email.includes('actor')).id;
    assigneeId = users.rows.find((user) => user.email.includes('assignee')).id;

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
       VALUES ($1, $2, 'Public Issues App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['issues:read', 'issues:write'],
      ]
    );
    await issueToken(readToken, ['issues:read']);
    await issueToken(writeToken, ['issues:write']);
    await issueToken(noScopeToken, []);

    const issues = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility, created_by
       )
       VALUES
         ($1, 'issue', 'Unowned public issue', $2, 'workspace', $4),
         ($1, 'issue', 'Already assigned public issue', $3, 'workspace', $4),
         ($1, 'issue', 'Private issue', $2, 'private', $4)
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({ priority: 'high' }),
        JSON.stringify({ priority: 'high', assignee_id: assigneeId }),
        userId,
      ]
    );
    issueId = issues.rows.find((issue) => issue.title === 'Unowned public issue').id;
    assignedIssueId = issues.rows.find((issue) => issue.title === 'Already assigned public issue').id;
    privateIssueId = issues.rows.find((issue) => issue.title === 'Private issue').id;
  });

  it('requires issues:write and names the missing scope', async () => {
    const response = await request(app)
      .post(`/api/v1/issues/${issueId}/assign`)
      .set('Authorization', `Bearer ${noScopeToken}`)
      .set('x-request-id', 'req_public_issues_missing_write')
      .send({ assignee_id: assigneeId });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      code: 'forbidden',
      message: 'Missing required scope: issues:write',
      details: { required_scope: 'issues:write' },
      request_id: 'req_public_issues_missing_write',
    });
  });

  it('lists and gets only workspace-visible issues with issues:read', async () => {
    const listResponse = await request(app)
      .get('/api/v1/issues?limit=10&priority=high')
      .set('Authorization', `Bearer ${readToken}`);

    expect(listResponse.status).toBe(200);
    expect(listResponse.body.next_cursor).toBeNull();
    expect(listResponse.body.data.map((issue: { id: string }) => issue.id)).toEqual(
      expect.arrayContaining([issueId, assignedIssueId])
    );
    expect(listResponse.body.data.map((issue: { id: string }) => issue.id)).not.toContain(privateIssueId);

    const getResponse = await request(app)
      .get(`/api/v1/issues/${issueId}`)
      .set('Authorization', `Bearer ${readToken}`);

    expect(getResponse.status).toBe(200);
    expect(getResponse.body).toMatchObject({
      id: issueId,
      title: 'Unowned public issue',
      priority: 'high',
      assignee_id: null,
    });
  });

  it('creates, updates, and changes status on public issues with ApiError-shaped failures', async () => {
    const createResponse = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', `Bearer ${writeToken}`)
      .send({
        title: 'External issue',
        priority: 'medium',
        assignee_id: assigneeId,
        estimate: 2,
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial body' }] }] },
      });

    expect(createResponse.status).toBe(201);
    expect(createResponse.body).toMatchObject({
      title: 'External issue',
      state: 'backlog',
      priority: 'medium',
      source: 'external',
      assignee_id: assigneeId,
      estimate: 2,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Initial body' }] }] },
    });

    const updateResponse = await request(app)
      .patch(`/api/v1/issues/${createResponse.body.id}`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({
        title: 'External issue updated',
        priority: 'urgent',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Updated body' }] }] },
      });

    expect(updateResponse.status).toBe(200);
    expect(updateResponse.body).toMatchObject({
      id: createResponse.body.id,
      title: 'External issue updated',
      priority: 'urgent',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Updated body' }] }] },
    });

    const staleUpdateResponse = await request(app)
      .patch(`/api/v1/issues/${createResponse.body.id}`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({
        expected_updated_at: '2000-01-01T00:00:00.000Z',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Stale body' }] }] },
      });

    expect(staleUpdateResponse.status).toBe(409);
    expect(staleUpdateResponse.body).toMatchObject({
      code: 'validation_failed',
      details: {
        service_code: 'STALE_ISSUE_UPDATE',
        expected_updated_at: '2000-01-01T00:00:00.000Z',
      },
    });

    const statusResponse = await request(app)
      .patch(`/api/v1/issues/${createResponse.body.id}/status`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({ state: 'done' });

    expect(statusResponse.status).toBe(200);
    expect(statusResponse.body).toMatchObject({
      id: createResponse.body.id,
      state: 'done',
    });
    expect(statusResponse.body.completed_at).toEqual(expect.any(String));

    const noFieldsResponse = await request(app)
      .patch(`/api/v1/issues/${createResponse.body.id}`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({});

    expect(noFieldsResponse.status).toBe(400);
    expect(noFieldsResponse.body).toMatchObject({
      code: 'validation_failed',
      message: 'No fields to update',
      details: { service_code: 'NO_FIELDS_TO_UPDATE' },
    });
  });

  it('publishes issue.created and issue.status_changed events from public issue service writes', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);

    const createResponse = await request(app)
      .post('/api/v1/issues')
      .set('Authorization', `Bearer ${writeToken}`)
      .send({
        title: 'External event issue',
        priority: 'medium',
        content: { type: 'doc', content: [{ type: 'paragraph' }] },
      });

    expect(createResponse.status).toBe(201);
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'issue.created',
      schema_version: 1,
      data: expect.objectContaining({
        issue: expect.objectContaining({
          id: createResponse.body.id,
          workspace_id: workspaceId,
          title: 'External event issue',
          state: 'backlog',
          priority: 'medium',
          assignee_id: null,
        }),
      }),
    }));

    const statusResponse = await request(app)
      .patch(`/api/v1/issues/${createResponse.body.id}/status`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({ state: 'done' });

    expect(statusResponse.status).toBe(200);
    expect(eventBus.published).toHaveLength(2);
    expect(eventBus.published[1]).toEqual(expect.objectContaining({
      type: 'issue.status_changed',
      schema_version: 1,
      data: expect.objectContaining({
        issue: expect.objectContaining({
          id: createResponse.body.id,
          workspace_id: workspaceId,
          title: 'External event issue',
        }),
        previous_status: 'backlog',
        status: 'done',
        changed_by: userId,
      }),
    }));
  });

  it('rejects public issue status closure when the parent has incomplete children', async () => {
    const { parentIssueId, childIssueId, cleanup } = await createParentWithIncompleteChild();

    try {
      const response = await request(app)
        .patch(`/api/v1/issues/${parentIssueId}/status`)
        .set('Authorization', `Bearer ${writeToken}`)
        .send({ state: 'done' });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'validation_failed',
        details: {
          service_code: 'incomplete_children',
          incomplete_children: [
            {
              id: childIssueId,
              title: 'Public child issue',
              state: 'todo',
            },
          ],
        },
      });

      const parent = await pool.query(
        `SELECT properties->>'state' AS state
         FROM documents
         WHERE id = $1`,
        [parentIssueId]
      );
      expect(parent.rows[0].state).toBe('in_progress');

      const association = await pool.query(
        `SELECT id
         FROM document_associations
         WHERE document_id = $1
           AND related_id = $2
           AND relationship_type = 'parent'`,
        [childIssueId, parentIssueId]
      );
      expect(association.rows.length).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('rejects public issue update closure when the parent has incomplete children', async () => {
    const { parentIssueId, childIssueId, cleanup } = await createParentWithIncompleteChild();

    try {
      const response = await request(app)
        .patch(`/api/v1/issues/${parentIssueId}`)
        .set('Authorization', `Bearer ${writeToken}`)
        .send({ state: 'cancelled' });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'validation_failed',
        details: {
          service_code: 'incomplete_children',
          incomplete_children: [
            {
              id: childIssueId,
              title: 'Public child issue',
              state: 'todo',
            },
          ],
        },
      });

      const parent = await pool.query(
        `SELECT properties->>'state' AS state
         FROM documents
         WHERE id = $1`,
        [parentIssueId]
      );
      expect(parent.rows[0].state).toBe('in_progress');

      const association = await pool.query(
        `SELECT id
         FROM document_associations
         WHERE document_id = $1
           AND related_id = $2
           AND relationship_type = 'parent'`,
        [childIssueId, parentIssueId]
      );
      expect(association.rows.length).toBe(1);
    } finally {
      await cleanup();
    }
  });

  it('assigns an unowned workspace issue and records history attribution to the OAuth app', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);
    const response = await request(app)
      .post(`/api/v1/issues/${issueId}/assign`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({ assignee_id: assigneeId });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      id: issueId,
      title: 'Unowned public issue',
      assignee_id: assigneeId,
    });

    const issue = await pool.query(
      `SELECT properties->>'assignee_id' AS assignee_id
       FROM documents
       WHERE id = $1`,
      [issueId]
    );
    expect(issue.rows[0].assignee_id).toBe(assigneeId);

    const history = await pool.query(
      `SELECT automated_by
       FROM document_history
       WHERE document_id = $1 AND field = 'assignee_id'
       ORDER BY created_at DESC
       LIMIT 1`,
      [issueId]
    );
    expect(history.rows[0].automated_by).toBe(clientId);
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'issue.assigned',
      schema_version: 1,
      data: expect.objectContaining({
        issue: expect.objectContaining({
          id: issueId,
          workspace_id: workspaceId,
          title: 'Unowned public issue',
        }),
        previous_assignee_id: null,
        assignee_id: assigneeId,
        assigned_by: userId,
      }),
    }));
  });

  it('returns a public conflict error when the issue is already assigned', async () => {
    const eventBus = new CapturingEventBus();
    PublicIssueService.setEventBusForTesting(eventBus);
    const response = await request(app)
      .post(`/api/v1/issues/${assignedIssueId}/assign`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({ assignee_id: userId });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'validation_failed',
      message: 'Issue already has an assignee',
      details: { service_code: 'PRECONDITION_FAILED' },
    });
    expect(eventBus.published).toEqual([]);
  });

  it('does not assign private issues through the public API', async () => {
    const response = await request(app)
      .post(`/api/v1/issues/${privateIssueId}/assign`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({ assignee_id: assigneeId });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      code: 'not_found',
      message: 'Issue not found',
    });

    const issue = await pool.query(
      `SELECT properties->>'assignee_id' AS assignee_id
       FROM documents
       WHERE id = $1`,
      [privateIssueId]
    );
    expect(issue.rows[0].assignee_id).toBeNull();
  });

  async function createParentWithIncompleteChild(): Promise<{
    parentIssueId: string;
    childIssueId: string;
    cleanup: () => Promise<void>;
  }> {
    const issues = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility, created_by
       )
       VALUES
         ($1, 'issue', 'Public parent issue', $2, 'workspace', $4),
         ($1, 'issue', 'Public child issue', $3, 'workspace', $4)
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({ state: 'in_progress', priority: 'medium' }),
        JSON.stringify({ state: 'todo', priority: 'medium' }),
        userId,
      ]
    );
    const parentIssueId = issues.rows.find((issue) => issue.title === 'Public parent issue').id;
    const childIssueId = issues.rows.find((issue) => issue.title === 'Public child issue').id;

    await pool.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES ($1, $2, 'parent')`,
      [childIssueId, parentIssueId]
    );

    return {
      parentIssueId,
      childIssueId,
      cleanup: async () => {
        await pool.query<never>(
          `DELETE FROM document_associations
           WHERE document_id IN ($1, $2)
              OR related_id IN ($1, $2)`,
          [parentIssueId, childIssueId]
        );
        await pool.query<never>('DELETE FROM documents WHERE id IN ($1, $2)', [parentIssueId, childIssueId]);
      },
    };
  }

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
