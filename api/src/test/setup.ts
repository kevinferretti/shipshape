import { beforeAll, afterAll } from 'vitest';
import { pool } from '../db/client.js';

// Test setup for API integration tests
// This runs before all tests in each test file

beforeAll(async () => {
  // Ensure test environment
  process.env.NODE_ENV = 'test';

  if (process.env.SKIP_API_TEST_DB_SETUP === '1') {
    return;
  }

  // Clean up test data from previous runs to prevent duplicate key errors
  // Use TRUNCATE CASCADE which is faster and bypasses row-level triggers
  // (audit_logs has AU-9 compliance triggers preventing DELETE)
  await pool.query<never>(`TRUNCATE TABLE
    oauth_refresh_tokens, oauth_access_tokens, oauth_authorization_codes, oauth_authorization_requests,
    public_api_audit_logs, webhook_deliveries, webhook_events, webhook_subscriptions,
    oauth_app_secret_rotations, oauth_apps, workspace_invites, sessions, files,
    document_links, document_history, comments, document_associations, document_snapshots, sprint_iterations,
    issue_iterations, documents, audit_logs, workspace_memberships,
    users, workspaces
    CASCADE`);
});

afterAll(async () => {
  // Close pool only at the very end - vitest handles this via globalTeardown
});
