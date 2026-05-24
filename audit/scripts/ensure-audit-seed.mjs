import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, getArg, hashString, repoRoot, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'seed';
const { runId, runDir, git } = await createRun(phase, suite);
const databaseUrl = process.env.DATABASE_URL || 'postgres://ship:ship_dev_password@localhost:5432/ship_dev';

let metrics;
let seedDataset = null;
let missing = [];

try {
  const pg = await import('pg');
  const { Pool } = pg.default || pg;
  const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false });
  try {
    const result = await ensureSeed(pool);
    seedDataset = result.seed_dataset;
    metrics = result;
  } finally {
    await pool.end();
  }
} catch (error) {
  missing.push(`Audit seed could not connect or run: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    seed_dataset: null,
  };
}

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  seedDataset,
  includeEnvironment: true,
  includeMigrationHash: true,
  extra: {
    database_target: process.env.DATABASE_URL ? 'env:DATABASE_URL' : 'local_default',
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('seed_dataset', missing.length === 0 ? 'complete' : 'incomplete', metrics.seed_dataset || {}, missing),
  ],
};
const methodology = `# Audit Seed Methodology

Command: \`pnpm audit:seed\`

The script connects to PostgreSQL using \`DATABASE_URL\` or the local Docker default, then extends the existing development seed data to the audit minimums:

- 500 documents
- 100 issues
- 20 users
- 10 sprints

Rows are tagged with \`properties.audit_seed = true\` so they can be distinguished from normal seed content. The script does not bypass routes during benchmarks; it only ensures the database volume exists before route-level measurements.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Audit seed run complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function ensureSeed(pool) {
  const workspace = await pool.query(`SELECT id FROM workspaces WHERE name = 'Ship Workspace' ORDER BY created_at LIMIT 1`);
  if (!workspace.rows[0]) {
    throw new Error('Ship Workspace not found. Run pnpm db:migrate and pnpm db:seed before audit:seed.');
  }
  const workspaceId = workspace.rows[0].id;

  const dev = await pool.query(`SELECT id FROM users WHERE LOWER(email) = LOWER('dev@ship.local') LIMIT 1`);
  if (!dev.rows[0]) throw new Error('dev@ship.local not found. Run pnpm db:seed first.');
  const devUserId = dev.rows[0].id;

  await ensureUsers(pool, workspaceId);
  await ensureDocuments(pool, workspaceId, devUserId, 'wiki', 500);
  await ensureDocuments(pool, workspaceId, devUserId, 'issue', 100);
  await ensureDocuments(pool, workspaceId, devUserId, 'sprint', 10);

  const countsResult = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM documents WHERE workspace_id = $1 AND deleted_at IS NULL) AS documents,
       (SELECT COUNT(*)::int FROM documents WHERE workspace_id = $1 AND document_type = 'issue' AND deleted_at IS NULL) AS issues,
       (SELECT COUNT(*)::int FROM users u JOIN workspace_memberships wm ON wm.user_id = u.id WHERE wm.workspace_id = $1) AS users,
       (SELECT COUNT(*)::int FROM documents WHERE workspace_id = $1 AND document_type = 'sprint' AND deleted_at IS NULL) AS sprints`,
    [workspaceId]
  );
  const sampleResult = await pool.query(
    `SELECT document_type, MIN(id::text) AS sample_id
     FROM documents
     WHERE workspace_id = $1 AND document_type IN ('wiki', 'issue', 'sprint') AND deleted_at IS NULL
     GROUP BY document_type`,
    [workspaceId]
  );
  const counts = countsResult.rows[0];
  const checksum = hashString(JSON.stringify({ workspaceId, counts, samples: sampleResult.rows }));
  return {
    status: 'complete',
    missing_fields: [],
    seed_dataset: {
      id: `audit-seed-${checksum.slice(0, 12)}`,
      checksum,
      workspace_id_hash: hashString(workspaceId),
      counts,
      samples: sampleResult.rows,
      minimums_met: counts.documents >= 500 && counts.issues >= 100 && counts.users >= 20 && counts.sprints >= 10,
    },
  };
}

async function ensureUsers(pool, workspaceId) {
  const existing = await pool.query(
    `SELECT COUNT(*)::int AS count
     FROM users u JOIN workspace_memberships wm ON wm.user_id = u.id
     WHERE wm.workspace_id = $1`,
    [workspaceId]
  );
  const current = existing.rows[0].count;
  for (let i = current + 1; i <= 20; i += 1) {
    const email = `audit.user${String(i).padStart(2, '0')}@ship.local`;
    const user = await pool.query(
      `INSERT INTO users (email, name, last_workspace_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET last_workspace_id = EXCLUDED.last_workspace_id
       RETURNING id`,
      [email, `Audit User ${i}`, workspaceId]
    );
    await pool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1, $2, 'member')
       ON CONFLICT (workspace_id, user_id) DO NOTHING`,
      [workspaceId, user.rows[0].id]
    );
    await pool.query(
      `INSERT INTO documents (workspace_id, document_type, title, properties, created_by)
       SELECT $1, 'person', $2, $3, $4
       WHERE NOT EXISTS (
         SELECT 1 FROM documents WHERE workspace_id = $1 AND document_type = 'person' AND properties->>'user_id' = $5
       )`,
      [workspaceId, `Audit User ${i}`, JSON.stringify({ user_id: user.rows[0].id, email, audit_seed: true }), user.rows[0].id, user.rows[0].id]
    );
  }
}

async function ensureDocuments(pool, workspaceId, devUserId, type, minimum) {
  const existing = await pool.query(
    `SELECT COUNT(*)::int AS count FROM documents WHERE workspace_id = $1 AND document_type = $2::document_type AND deleted_at IS NULL`,
    [workspaceId, type]
  );
  for (let i = existing.rows[0].count + 1; i <= minimum; i += 1) {
    const title = `Audit ${type} ${String(i).padStart(4, '0')}`;
    const properties = type === 'issue'
      ? { audit_seed: true, state: i % 5 === 0 ? 'done' : 'backlog', priority: i % 3 === 0 ? 'high' : 'medium', source: 'internal' }
      : type === 'sprint'
        ? { audit_seed: true, sprint_number: i, status: i % 2 === 0 ? 'active' : 'planning', assignee_ids: [devUserId] }
        : { audit_seed: true };
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `${title} audit content for realistic local measurements.` }] }] };
    const ticketNumber = type === 'issue' ? i : null;
    await pool.query(
      `INSERT INTO documents (workspace_id, document_type, title, content, properties, created_by, position, ticket_number)
       VALUES ($1, $2::document_type, $3, $4, $5, $6, $7, $8)`,
      [workspaceId, type, title, JSON.stringify(content), JSON.stringify(properties), devUserId, i, ticketNumber]
    );
  }
}
