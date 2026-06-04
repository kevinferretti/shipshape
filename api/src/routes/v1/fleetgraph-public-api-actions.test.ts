import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import bcrypt from 'bcryptjs';
import { ShipClient } from '@ship/sdk';
import { createApp } from '../../app.js';
import { pool } from '../../db/client.js';
import {
  approveFleetGraphActionProposal,
  createFleetGraphPublicApiToken,
  FLEETGRAPH_AGENT_PUBLIC_API_SCOPES,
  fleetGraphAgentClientId,
} from '../../services/fleetgraph-actions.js';

describe('FleetGraph public API action path', () => {
  const testRunId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const previousFlag = process.env.FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED;
  const previousBaseUrl = process.env.FLEETGRAPH_PUBLIC_API_BASE_URL;

  let server: http.Server;
  let baseUrl: string;
  let workspaceId: string;
  let userId: string;
  let assigneeId: string;
  let issueId: string;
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
    process.env.FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED = 'true';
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
    if (previousFlag === undefined) {
      delete process.env.FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED;
    } else {
      process.env.FLEETGRAPH_PUBLIC_API_ACTIONS_ENABLED = previousFlag;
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

    await expect(ship.agent.getFleetGraphContext({ document_id: issueId })).resolves.toMatchObject({
      workspace: { id: workspaceId },
      context: {
        id: issueId,
        document_type: 'issue',
        title: 'FleetGraph assign through public API',
      },
    });
    await expect(ship.agent.listFleetGraphProactiveCandidates()).resolves.toMatchObject({
      data: expect.any(Array),
    });

    const contextAudit = await waitForPublicAuditRow('GET /api/v1/agent/fleetgraph/context');
    expect(contextAudit).toMatchObject({
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      required_scope: 'documents:read',
      status_code: 200,
    });

    const candidateAudit = await waitForPublicAuditRow('GET /api/v1/agent/fleetgraph/proactive-candidates');
    expect(candidateAudit).toMatchObject({
      client_id: fleetGraphAgentClientId(workspaceId),
      user_id: userId,
      required_scope: 'issues:read',
      status_code: 200,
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
    });

    const app = await pool.query(
      `SELECT requested_scopes
       FROM oauth_apps
       WHERE client_id = $1`,
      [fleetGraphAgentClientId(workspaceId)]
    );
    expect(app.rows[0].requested_scopes).toEqual([...FLEETGRAPH_AGENT_PUBLIC_API_SCOPES]);
  });

  async function waitForPublicAuditRow(route: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const audit = await pool.query(
        `SELECT client_id, user_id, route, required_scope, status_code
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
