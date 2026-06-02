import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthClientSecret } from '../../services/oauth-apps.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import { SprintService } from '../../services/sprints.js';
import type { IEventBus } from '../../platform/events/IEventBus.js';
import type { PlatformEvent } from '../../platform/events/EventRegistry.js';

describe('public v1 sprints API', () => {
  const app = createApp();
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const clientId = `ship_oac_sprints_${testRunId}`;
  const clientSecret = `ship_oas_sprints_${testRunId}`;
  const readToken = `pf_at_sprints_read_${testRunId}`;
  const writeToken = `pf_at_sprints_write_${testRunId}`;
  const noScopeToken = `pf_at_sprints_none_${testRunId}`;

  let workspaceId: string;
  let userId: string;
  let sprintId: string;
  let privateSprintId: string;
  let directCompleteSprintId: string;
  let issueId: string;
  let privateIssueId: string;

  afterEach(() => {
    SprintService.resetEventBusForTesting();
  });

  beforeAll(async () => {
    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`Public Sprints ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const user = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'Public Sprints Actor')
       RETURNING id`,
      [`public-sprints-actor-${testRunId}@ship.local`, await bcrypt.hash('password', 10)]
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
       VALUES ($1, $2, 'Public Sprints App', $3, $4, $5, $6)`,
      [
        workspaceId,
        userId,
        clientId,
        hashOAuthClientSecret(clientSecret),
        ['https://client.example.com/callback'],
        ['sprints:read', 'sprints:write'],
      ]
    );
    await issueToken(readToken, ['sprints:read']);
    await issueToken(writeToken, ['sprints:write']);
    await issueToken(noScopeToken, []);

    const sprints = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility, created_by
       )
       VALUES
         ($1, 'sprint', 'Public planning sprint', $2, 'workspace', $4),
         ($1, 'sprint', 'Private planning sprint', $3, 'private', $4),
         ($1, 'sprint', 'Direct complete sprint', $2, 'workspace', $4)
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({ sprint_number: 1, status: 'planning' }),
        JSON.stringify({ sprint_number: 2, status: 'planning' }),
        userId,
      ]
    );
    sprintId = sprints.rows.find((sprint) => sprint.title === 'Public planning sprint').id;
    privateSprintId = sprints.rows.find((sprint) => sprint.title === 'Private planning sprint').id;
    directCompleteSprintId = sprints.rows.find((sprint) => sprint.title === 'Direct complete sprint').id;

    const issues = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility, created_by
       )
       VALUES
         ($1, 'issue', 'Sprint scoped issue', $2, 'workspace', $4),
         ($1, 'issue', 'Private sprint scoped issue', $3, 'private', $4)
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({ state: 'todo', priority: 'medium' }),
        JSON.stringify({ state: 'done', priority: 'medium' }),
        userId,
      ]
    );
    issueId = issues.rows.find((issue) => issue.title === 'Sprint scoped issue').id;
    privateIssueId = issues.rows.find((issue) => issue.title === 'Private sprint scoped issue').id;

    await pool.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES ($1, $3, 'sprint'), ($2, $3, 'sprint')`,
      [issueId, privateIssueId, sprintId]
    );
  });

  it('requires sprints:read and names the missing scope', async () => {
    const response = await request(app)
      .get('/api/v1/sprints')
      .set('Authorization', `Bearer ${noScopeToken}`)
      .set('x-request-id', 'req_public_sprints_missing_read');

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      code: 'forbidden',
      message: 'Missing required scope: sprints:read',
      details: { required_scope: 'sprints:read' },
      request_id: 'req_public_sprints_missing_read',
    });
  });

  it('lists and gets only workspace-visible sprints with sprints:read', async () => {
    const listResponse = await request(app)
      .get('/api/v1/sprints?limit=10&status=planning')
      .set('Authorization', `Bearer ${readToken}`);

    expect(listResponse.status).toBe(200);
    expect(listResponse.body.next_cursor).toBeNull();
    expect(listResponse.body.data.map((sprint: { id: string }) => sprint.id)).toContain(sprintId);
    expect(listResponse.body.data.map((sprint: { id: string }) => sprint.id)).not.toContain(privateSprintId);

    const getResponse = await request(app)
      .get(`/api/v1/sprints/${sprintId}`)
      .set('Authorization', `Bearer ${readToken}`);

    expect(getResponse.status).toBe(200);
    expect(getResponse.body).toMatchObject({
      id: sprintId,
      title: 'Public planning sprint',
      sprint_number: 1,
      status: 'planning',
      issue_count: 1,
      completed_count: 0,
    });
  });

  it('starts and completes a sprint with sprints:write', async () => {
    const eventBus = new CapturingEventBus();
    SprintService.setEventBusForTesting(eventBus);

    const startResponse = await request(app)
      .post(`/api/v1/sprints/${sprintId}/start`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({});

    expect(startResponse.status).toBe(200);
    expect(startResponse.body).toMatchObject({
      id: sprintId,
      status: 'active',
      snapshot_issue_count: 1,
      planned_issue_ids: [issueId],
    });
    expect(startResponse.body.planned_issue_ids).not.toContain(privateIssueId);
    expect(startResponse.body.started_at).toEqual(expect.any(String));
    expect(eventBus.published).toHaveLength(1);
    expect(eventBus.published[0]).toEqual(expect.objectContaining({
      type: 'sprint.started',
      schema_version: 1,
      data: expect.objectContaining({
        sprint: expect.objectContaining({
          id: sprintId,
          workspace_id: workspaceId,
          title: 'Public planning sprint',
          status: 'active',
        }),
        started_by: userId,
      }),
    }));

    const completeResponse = await request(app)
      .post(`/api/v1/sprints/${sprintId}/complete`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({});

    expect(completeResponse.status).toBe(200);
    expect(completeResponse.body).toMatchObject({
      id: sprintId,
      status: 'completed',
    });
    expect(completeResponse.body.completed_at).toEqual(expect.any(String));
    expect(eventBus.published).toHaveLength(2);
    expect(eventBus.published[1]).toEqual(expect.objectContaining({
      type: 'sprint.completed',
      schema_version: 1,
      data: expect.objectContaining({
        sprint: expect.objectContaining({
          id: sprintId,
          workspace_id: workspaceId,
          title: 'Public planning sprint',
          status: 'completed',
        }),
        completed_by: userId,
      }),
    }));
  });

  it('rejects completing a sprint before it has started', async () => {
    const eventBus = new CapturingEventBus();
    SprintService.setEventBusForTesting(eventBus);

    const response = await request(app)
      .post(`/api/v1/sprints/${directCompleteSprintId}/complete`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({});

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'validation_failed',
      message: 'Cannot complete sprint from planning',
      details: { service_code: 'INVALID_SPRINT_TRANSITION' },
    });
    expect(eventBus.published).toEqual([]);
  });

  it('does not expose private sprints through public transitions', async () => {
    const response = await request(app)
      .post(`/api/v1/sprints/${privateSprintId}/start`)
      .set('Authorization', `Bearer ${writeToken}`)
      .send({});

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      code: 'not_found',
      message: 'Sprint not found',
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
