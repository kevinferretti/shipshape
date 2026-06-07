import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { ShipApiError, ShipClient } from '@ship/sdk';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import { hashOAuthToken } from '../../services/oauth-flow.js';
import {
  approveFleetGraphActionProposal,
} from '../../services/fleetgraph-actions.js';
import {
  createFleetGraphPublicApiToken,
  FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
  fleetGraphAgentClientId,
} from '../../services/oauth-fleetgraph-agent.js';

describe('FleetGraph public API action path', () => {
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const previousLegacyFlag = process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
  const previousBaseUrl = process.env.FLEETGRAPH_PUBLIC_API_BASE_URL;

  let server: http.Server;
  let baseUrl: string;
  let workspaceId: string;
  let userId: string;
  let assigneeId: string;
  let issueId: string;
  let privateIssueId: string;
  let privateContextDocId: string;
  let privateRelatedDocId: string;
  let privateProjectId: string;
  let actionId: string;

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
    delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    process.env.FLEETGRAPH_PUBLIC_API_BASE_URL = baseUrl;

    const workspace = await pool.query(
      `INSERT INTO workspaces (name) VALUES ($1) RETURNING id`,
      [`FleetGraph Public API ${testRunId}`]
    );
    workspaceId = workspace.rows[0].id;

    const users = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES
         ($1, $3, 'FleetGraph Approver'),
         ($2, $3, 'FleetGraph Assignee')
       RETURNING id, email`,
      [
        `fleetgraph-approver-${testRunId}@ship.local`,
        `fleetgraph-assignee-${testRunId}@ship.local`,
        await bcrypt.hash('password', 10),
      ]
    );
    userId = users.rows.find((user) => user.email.includes('approver')).id;
    assigneeId = users.rows.find((user) => user.email.includes('assignee')).id;

    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
      [workspaceId, userId, assigneeId]
    );

    const issue = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, properties, visibility, created_by
       )
       VALUES ($1, 'issue', 'FleetGraph assign through public API', $2, 'workspace', $3)
       RETURNING id`,
      [workspaceId, JSON.stringify({ priority: 'high' }), userId]
    );
    issueId = issue.rows[0].id;

    const privateDocs = await pool.query(
      `INSERT INTO documents (
         workspace_id, document_type, title, content, properties, visibility, created_by
       )
       VALUES
         ($1, 'issue', 'Private FleetGraph candidate', $2, $3, 'private', $5),
         ($1, 'wiki', 'Private FleetGraph context', $2, '{}', 'private', $5),
         ($1, 'wiki', 'Private FleetGraph related', $2, '{}', 'private', $5),
         ($1, 'project', 'Private FleetGraph project', $2, $4, 'private', $5)
       RETURNING id, title`,
      [
        workspaceId,
        JSON.stringify({
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'private FleetGraph content' }] }],
        }),
        JSON.stringify({ priority: 'high', state: 'backlog' }),
        JSON.stringify({ accountable_id: assigneeId }),
        userId,
      ]
    );
    privateIssueId = privateDocs.rows.find((doc) => doc.title === 'Private FleetGraph candidate').id;
    privateContextDocId = privateDocs.rows.find((doc) => doc.title === 'Private FleetGraph context').id;
    privateRelatedDocId = privateDocs.rows.find((doc) => doc.title === 'Private FleetGraph related').id;
    privateProjectId = privateDocs.rows.find((doc) => doc.title === 'Private FleetGraph project').id;

    await pool.query<never>(
      `INSERT INTO document_associations (document_id, related_id, relationship_type)
       VALUES
         ($1, $2, 'parent'),
         ($1, $3, 'project')`,
      [issueId, privateRelatedDocId, privateProjectId]
    );

    const action = await pool.query(
      `INSERT INTO fleetgraph_action_proposals (
         workspace_id, action_type, target_document_id, target_user_id, payload, preconditions
       )
       VALUES ($1, 'assign_issue', $2, $3, $4, '{}')
       RETURNING id`,
      [
        workspaceId,
        issueId,
        assigneeId,
        JSON.stringify({ assignee_id: assigneeId }),
      ]
    );
    actionId = action.rows[0].id;
  });

  afterAll(async () => {
    if (previousLegacyFlag === undefined) {
      delete process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED;
    } else {
      process.env.FLEETGRAPH_LEGACY_DIRECT_ACTIONS_ENABLED = previousLegacyFlag;
    }

    if (previousBaseUrl === undefined) {
      delete process.env.FLEETGRAPH_PUBLIC_API_BASE_URL;
    } else {
      process.env.FLEETGRAPH_PUBLIC_API_BASE_URL = previousBaseUrl;
    }

    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });

  it('reads FleetGraph context through OAuth, SDK, /api/v1, and public audit', async () => {
    const token = await createFleetGraphPublicApiToken({
      workspaceId,
      userId,
      scopes: FLEETGRAPH_AGENT_PUBLIC_API_SCOPES.filter((scope) => scope.endsWith(':read')),
    });
    const ship = new ShipClient({ baseUrl, token });

    const contextResponse = await ship.agent.getFleetGraphContext({ document_id: issueId });
    expect(contextResponse).toMatchObject({
      workspace: { id: workspaceId },
      context: {
        id: issueId,
        document_type: 'issue',
        title: 'FleetGraph assign through public API',
      },
    });
    expect(contextResponse.context?.associations.map((doc) => doc.id)).not.toContain(privateRelatedDocId);
    expect(contextResponse.context?.related_documents.map((doc) => doc.id)).not.toContain(privateRelatedDocId);

    await expect(ship.agent.getFleetGraphContext({ document_id: privateContextDocId })).resolves.toMatchObject({
      workspace: { id: workspaceId },
      context: null,
    });

    const candidatesResponse = await ship.agent.listFleetGraphProactiveCandidates();
    expect(candidatesResponse).toMatchObject({
      data: expect.any(Array),
    });
    expect(candidatesResponse.data.map((candidate) => candidate.id)).not.toContain(privateIssueId);
    const publicIssueCandidate = candidatesResponse.data.find((candidate) => candidate.id === issueId);
    expect(publicIssueCandidate).toMatchObject({
      project_id: null,
      project_title: null,
      accountable_id: null,
      accountable_name: null,
    });

    const contextAudit = await waitForPublicAuditRow('GET /api/v1/agent/fleetgraph/context');
    expect(contextAudit).toMatchObject({
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      required_scope: 'documents:read issues:read sprints:read',
      status_code: 200,
      latency_ms: expect.any(Number),
      request_id: expectValidRequestId(),
    });

    const candidateAudit = await waitForPublicAuditRow('GET /api/v1/agent/fleetgraph/proactive-candidates');
    expect(candidateAudit).toMatchObject({
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      required_scope: 'issues:read',
      status_code: 200,
      latency_ms: expect.any(Number),
      request_id: expectValidRequestId(),
    });
  });

  it('executes approved actions through OAuth, SDK, /api/v1, and public audit', async () => {
    const result = await approveFleetGraphActionProposal({
      workspaceId,
      userId,
      actionId,
    });

    expect(result.status).toBe('executed');
    expect(result.target_user_id).toBe(assigneeId);

    const issue = await pool.query(
      `SELECT properties->>'assignee_id' AS assignee_id
       FROM documents
       WHERE id = $1`,
      [issueId]
    );
    expect(issue.rows[0].assignee_id).toBe(assigneeId);

    const audit = await waitForPublicAuditRow('POST /api/v1/issues/:id/assign');
    expect(audit).toMatchObject({
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      route: 'POST /api/v1/issues/:id/assign',
      required_scope: 'issues:write',
      status_code: 200,
      latency_ms: expect.any(Number),
      request_id: expectValidRequestId(),
    });

    const app = await pool.query(
      `SELECT requested_scopes
       FROM oauth_apps
       WHERE client_id = $1`,
      [fleetGraphAgentClientId(workspaceId)]
    );
    expect(app.rows[0].requested_scopes).toEqual([...FLEETGRAPH_AGENT_PUBLIC_API_SCOPES]);
  });

  it('mints only a short-lived first-party token for the FleetGraph app', async () => {
    const token = await createFleetGraphPublicApiToken({
      workspaceId,
      userId,
      scopes: ['issues:read'],
    });

    const tokenRow = await pool.query(
      `SELECT t.oauth_app_id, t.client_id, t.user_id, t.workspace_id, t.scopes,
              t.expires_at > NOW() AS expires_in_future,
              t.expires_at <= NOW() + INTERVAL '5 minutes 5 seconds' AS expires_within_budget,
              a.id AS app_id,
              a.name AS app_name,
              a.client_type
       FROM oauth_access_tokens t
       JOIN oauth_apps a ON a.id = t.oauth_app_id
       WHERE t.token_hash = $1`,
      [hashOAuthToken(token)]
    );

    expect(tokenRow.rows[0]).toMatchObject({
      oauth_app_id: tokenRow.rows[0].app_id,
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      workspace_id: workspaceId,
      scopes: ['issues:read'],
      expires_in_future: true,
      expires_within_budget: true,
      app_name: 'FleetGraph Agent',
      client_type: 'confidential',
    });
  });

  it('rejects minted FleetGraph tokens after the first-party app is revoked', async () => {
    const clientId = fleetGraphAgentClientId(workspaceId);
    const token = await createFleetGraphPublicApiToken({
      workspaceId,
      userId,
      scopes: ['issues:read'],
    });
    await pool.query<never>(
      `UPDATE oauth_apps
       SET revoked_at = NOW()
       WHERE client_id = $1`,
      [clientId]
    );

    const ship = new ShipClient({ baseUrl, token });
    try {
      await expect(ship.me()).rejects.toMatchObject({
        code: 'revoked_app',
        status: 401,
      } satisfies Partial<ShipApiError>);
    } finally {
      await pool.query<never>(
        `UPDATE oauth_apps
         SET revoked_at = NULL
         WHERE client_id = $1`,
        [clientId]
      );
    }
  });

  it('keeps old FleetGraph tokens invalid after app owner deletion and deterministic app recreation', async () => {
    const clientId = fleetGraphAgentClientId(workspaceId);
    const owner = await pool.query(
      `INSERT INTO users (email, password_hash, name)
       VALUES ($1, $2, 'FleetGraph App Owner')
       RETURNING id`,
      [
        `fleetgraph-owner-${testRunId}@ship.local`,
        await bcrypt.hash('password', 10),
      ]
    );
    const ownerId = owner.rows[0].id;
    await pool.query<never>(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [workspaceId, ownerId]
    );
    await pool.query<never>(
      `DELETE FROM oauth_apps
       WHERE client_id = $1`,
      [clientId]
    );
    await pool.query<never>(
      `INSERT INTO oauth_apps (
         workspace_id, owner_user_id, name, client_id, client_secret_hash,
         client_type, redirect_uris, requested_scopes
       )
       VALUES ($1, $2, 'FleetGraph Agent', $3, $4, 'confidential', $5, $6)`,
      [
        workspaceId,
        ownerId,
        clientId,
        await bcrypt.hash('fleetgraph-secret', 10),
        ['https://ship.local/fleetgraph-agent/oauth-placeholder'],
        FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
      ]
    );

    const oldToken = await createFleetGraphPublicApiToken({
      workspaceId,
      userId,
      scopes: ['issues:read'],
    });
    await pool.query<never>(
      `UPDATE oauth_access_tokens
       SET oauth_app_id = NULL
       WHERE token_hash = $1`,
      [hashOAuthToken(oldToken)]
    );
    await pool.query<never>(
      `DELETE FROM users
       WHERE id = $1`,
      [ownerId]
    );
    const legacyToken = await pool.query(
      `SELECT id, oauth_app_id, revoked_at
       FROM oauth_access_tokens
       WHERE token_hash = $1`,
      [hashOAuthToken(oldToken)]
    );
    expect(legacyToken.rowCount).toBe(1);
    expect(legacyToken.rows[0]).toMatchObject({
      oauth_app_id: null,
      revoked_at: null,
    });

    await createFleetGraphPublicApiToken({
      workspaceId,
      userId,
      scopes: ['issues:read'],
    });

    const ship = new ShipClient({ baseUrl, token: oldToken });
    await expect(ship.me()).rejects.toMatchObject({
      code: 'invalid_token',
      status: 401,
    } satisfies Partial<ShipApiError>);
  });

  async function waitForPublicAuditRow(route: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const audit = await pool.query(
        `SELECT client_id, user_id, route, required_scope, status_code, latency_ms, request_id
         FROM public_api_audit_logs
         WHERE workspace_id = $1
           AND route = $2
         ORDER BY created_at DESC
         LIMIT 1`,
        [workspaceId, route]
      );
      if (audit.rows[0]) {
        return audit.rows[0];
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    throw new Error('FleetGraph public API audit row was not persisted');
  }
});

function expectValidRequestId(): ReturnType<typeof expect.stringMatching> {
  return expect.stringMatching(/^(req_[A-Za-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i);
}
