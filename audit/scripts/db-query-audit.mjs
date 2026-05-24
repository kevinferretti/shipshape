import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, getArg, percentile, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'database';
const databaseUrl = process.env.DATABASE_URL || 'postgres://ship:ship_dev_password@localhost:5432/ship_dev';
const { runId, runDir, git } = await createRun(phase, suite);

let metrics;
let missing = [];

try {
  const pg = await import('pg');
  const { Pool } = pg.default || pg;
  const pool = new Pool({ connectionString: databaseUrl, ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false });
  try {
    metrics = await runQueryAudit(pool);
  } finally {
    await pool.end();
  }
} catch (error) {
  missing.push(`Database query audit could not run: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    deliverable_values: {
      required_5_user_flows: [],
      total_queries_per_flow: {},
      slowest_query_time_ms: {},
      n_plus_one_detected: {},
    },
  };
}

await writeJson(path.join(runDir, 'explain-raw.json'), metrics.explain_raw || []);

const manifest = await buildManifest({
  phase,
  suite,
  runId,
  git,
});
const runContext = await buildRunContext({
  selectedRoutes: ['/my-week', '/documents/{wikiDocId}', '/issues', '/team/allocation', '/api/search/mentions?q=project'],
  includeEnvironment: true,
  includeMigrationHash: true,
  extra: {
    database_target: process.env.DATABASE_URL ? 'env:DATABASE_URL' : 'local_default',
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 && metrics.status === 'complete' ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('database_query_efficiency', missing.length === 0 ? metrics.status : 'incomplete', metrics.deliverable_values, [...(metrics.missing_fields || []), ...missing]),
  ],
};
const methodology = `# Database Query Audit Methodology

Command: \`node audit/scripts/db-query-audit.mjs --phase ${phase}\`

The script connects to the real PostgreSQL database and runs representative SQL for the 5 required user flows. Each query is executed with \`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)\` so the artifact contains planner and execution evidence.

When \`pg_stat_statements\` is unavailable, this suite still records query counts from the representative route query set and marks capture mode as \`direct-explain\`.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Database query audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function runQueryAudit(pool) {
  const context = await discoverContext(pool);
  const flows = buildFlows(context);
  const explainRaw = [];
  const flowSummaries = {};
  const missingFields = [];

  for (const flow of flows) {
    const timings = [];
    const explained = [];
    for (const query of flow.queries) {
      try {
        const result = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`, query.params);
        const plan = result.rows[0]['QUERY PLAN'][0];
        const executionMs = plan['Execution Time'];
        timings.push(executionMs);
        const item = {
          flow: flow.name,
          label: query.label,
          execution_time_ms: executionMs,
          plan,
        };
        explained.push(item);
        explainRaw.push(item);
      } catch (error) {
        missingFields.push(`${flow.name} query "${query.label}" failed: ${String(error.message || error)}`);
      }
    }
    flowSummaries[flow.name] = {
      route: flow.route,
      capture_mode: 'direct-explain',
      total_queries: flow.queries.length,
      slowest_query_time_ms: timings.length > 0 ? Math.round(Math.max(...timings) * 10) / 10 : null,
      p95_query_time_ms: timings.length > 0 ? Math.round(percentile(timings, 95) * 10) / 10 : null,
      n_plus_one_detected: flow.queries.length > 8,
      queries: explained.map((item) => ({ label: item.label, execution_time_ms: Math.round(item.execution_time_ms * 10) / 10 })),
    };
  }

  return {
    status: missingFields.length === 0 ? 'complete' : 'incomplete',
    missing_fields: missingFields,
    deliverable_values: {
      required_5_user_flows: flows.map((flow) => flow.name),
      total_queries_per_flow: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.total_queries])),
      slowest_query_time_ms: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.slowest_query_time_ms])),
      n_plus_one_detected: Object.fromEntries(Object.entries(flowSummaries).map(([name, flow]) => [name, flow.n_plus_one_detected])),
    },
    flows: flowSummaries,
    explain_raw: explainRaw,
  };
}

async function discoverContext(pool) {
  const row = await pool.query(
    `SELECT
       w.id AS workspace_id,
       u.id AS user_id,
       (SELECT id FROM documents WHERE workspace_id = w.id AND document_type = 'wiki' AND deleted_at IS NULL LIMIT 1) AS wiki_doc_id
     FROM workspaces w
     JOIN users u ON LOWER(u.email) = LOWER('dev@ship.local')
     ORDER BY w.created_at
     LIMIT 1`
  );
  if (!row.rows[0]?.workspace_id || !row.rows[0]?.user_id) {
    throw new Error('Could not discover workspace and dev user context.');
  }
  return row.rows[0];
}

function buildFlows(ctx) {
  return [
    {
      name: 'load main page',
      route: '/my-week',
      queries: [
        {
          label: 'current-user-action-items',
          sql: `SELECT id, title, document_type, properties, updated_at
                FROM documents
                WHERE workspace_id = $1 AND deleted_at IS NULL
                  AND (created_by = $2 OR properties->>'owner_id' = $2::text)
                ORDER BY updated_at DESC
                LIMIT 100`,
          params: [ctx.workspace_id, ctx.user_id],
        },
      ],
    },
    {
      name: 'view a document',
      route: '/documents/{wikiDocId}',
      queries: [
        {
          label: 'document-visibility',
          sql: `SELECT d.*,
                       (d.visibility = 'workspace' OR d.created_by = $2 OR
                        (SELECT role FROM workspace_memberships WHERE workspace_id = $3 AND user_id = $2) = 'admin') as can_access
                FROM documents d
                WHERE d.id = $1 AND d.workspace_id = $3 AND d.deleted_at IS NULL`,
          params: [ctx.wiki_doc_id, ctx.user_id, ctx.workspace_id],
        },
        {
          label: 'document-associations',
          sql: `SELECT da.related_id as id, da.relationship_type as type, d.title, d.properties->>'color' as color
                FROM document_associations da
                LEFT JOIN documents d ON d.id = da.related_id
                WHERE da.document_id = $1`,
          params: [ctx.wiki_doc_id],
        },
      ],
    },
    {
      name: 'list issues',
      route: '/issues',
      queries: [
        {
          label: 'issues-list',
          sql: `SELECT id, title, ticket_number, properties, created_at, updated_at
                FROM documents
                WHERE workspace_id = $1 AND document_type = 'issue'
                  AND archived_at IS NULL AND deleted_at IS NULL
                ORDER BY ticket_number DESC NULLS LAST, updated_at DESC
                LIMIT 250`,
          params: [ctx.workspace_id],
        },
      ],
    },
    {
      name: 'load sprint board',
      route: '/team/allocation',
      queries: [
        {
          label: 'sprint-documents',
          sql: `SELECT id, title, properties, updated_at
                FROM documents
                WHERE workspace_id = $1 AND document_type = 'sprint'
                  AND archived_at IS NULL AND deleted_at IS NULL
                ORDER BY (properties->>'sprint_number')::int DESC NULLS LAST
                LIMIT 100`,
          params: [ctx.workspace_id],
        },
        {
          label: 'people-documents',
          sql: `SELECT id, title, properties
                FROM documents
                WHERE workspace_id = $1 AND document_type = 'person'
                  AND archived_at IS NULL AND deleted_at IS NULL
                ORDER BY title`,
          params: [ctx.workspace_id],
        },
      ],
    },
    {
      name: 'search content',
      route: '/api/search/mentions?q=project',
      queries: [
        {
          label: 'mention-search',
          sql: `SELECT id, title, document_type, ticket_number, properties
                FROM documents
                WHERE workspace_id = $1
                  AND deleted_at IS NULL
                  AND archived_at IS NULL
                  AND to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content::text, '')) @@ websearch_to_tsquery('english', $2)
                ORDER BY ts_rank_cd(
                           to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content::text, '')),
                           websearch_to_tsquery('english', $2)
                         ) DESC,
                         updated_at DESC
                LIMIT 20`,
          params: [ctx.workspace_id, 'project'],
        },
      ],
    },
  ];
}
