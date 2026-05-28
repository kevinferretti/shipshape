import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

type FetchEvidence = {
  ok: boolean;
  status: number | null;
  content_type: string | null;
  body?: unknown;
  body_excerpt?: string;
  error?: string;
};

type FleetGraphStatus = {
  openai_configured?: boolean;
  langsmith_configured?: boolean;
  scheduler_enabled?: boolean;
  polling_enabled?: boolean;
  effective_polling_enabled?: boolean;
  model?: string;
  scheduler_concurrency?: number;
  trace_sharing_enabled?: boolean;
  recent_runs?: Array<{
    id?: string;
    trigger_type?: string;
    trigger_source?: string;
    status?: string;
    branch?: string | null;
    trace_url?: string | null;
    created_at?: string;
    completed_at?: string | null;
  }>;
};

type FleetGraphRunResponse = {
  run_id?: string;
  branch?: string | null;
  trace_url?: string | null;
  findings_count?: number;
  error?: string;
};

type Check = {
  ok: boolean;
  detail?: string;
};

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  printHelp();
  process.exit(0);
}

const baseUrl = normalizeBaseUrl(
  args.url || process.env.FLEETGRAPH_DEPLOYMENT_URL || process.env.SHIP_DEPLOYMENT_URL || process.env.SHIP_APP_URL
);
const apiToken = process.env.SHIP_API_TOKEN || process.env.FLEETGRAPH_API_TOKEN;
const expectedCommit = args.expectedCommit || process.env.SHIP_EXPECTED_COMMIT || process.env.GIT_COMMIT || null;
const outputPath = resolve(
  args.out ||
    process.env.FLEETGRAPH_DEPLOYMENT_EVIDENCE_PATH ||
    `artifacts/fleetgraph-deployment-evidence-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
);

if (!baseUrl) {
  throw new Error('Set FLEETGRAPH_DEPLOYMENT_URL, SHIP_DEPLOYMENT_URL, or pass --url <https://host>.');
}

if (!apiToken) {
  throw new Error('Set SHIP_API_TOKEN or FLEETGRAPH_API_TOKEN. The token is used for verification but is not written to evidence.');
}

const appUrl = baseUrl;
const healthUrl = `${baseUrl}/health`;
const runUrl = `${baseUrl}/api/fleetgraph/run`;
const statusUrl = `${baseUrl}/api/fleetgraph/status`;

const [app, health] = await Promise.all([
  fetchEvidence(appUrl),
  fetchEvidence(healthUrl),
]);

const manualRun = args.runFleetGraph
  ? await fetchEvidence(
      runUrl,
      {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    )
  : null;

const fleetgraphStatus = await fetchEvidence(statusUrl, { Authorization: `Bearer ${apiToken}` });

const statusBody = isRecord(fleetgraphStatus.body) ? fleetgraphStatus.body as FleetGraphStatus : {};
const healthBody = isRecord(health.body) ? health.body as Record<string, unknown> : {};
const build = isRecord(healthBody.build) ? healthBody.build as Record<string, unknown> : {};
const healthCommit = typeof build.commit === 'string' ? build.commit : null;
const manualRunBody = isRecord(manualRun?.body) ? manualRun.body as FleetGraphRunResponse : null;
const tracedRuns = Array.isArray(statusBody.recent_runs)
  ? statusBody.recent_runs.filter((run) => Boolean(run.trace_url))
  : [];

const checks: Record<string, Check> = {
  public_app_accessible: {
    ok: app.ok,
    detail: app.status == null ? app.error : `HTTP ${app.status}`,
  },
  health_ok: {
    ok: health.ok && healthBody.status === 'ok',
    detail: health.status == null ? health.error : `HTTP ${health.status}`,
  },
  authenticated_fleetgraph_status_ok: {
    ok: fleetgraphStatus.ok,
    detail: fleetgraphStatus.status == null ? fleetgraphStatus.error : `HTTP ${fleetgraphStatus.status}`,
  },
  manual_fleetgraph_run_ok: {
    ok: args.runFleetGraph ? Boolean(manualRun?.ok && manualRunBody?.run_id) : true,
    detail: args.runFleetGraph
      ? manualRun?.status == null
        ? manualRun?.error
        : `HTTP ${manualRun.status}, run ${manualRunBody?.run_id || '<missing>'}`
      : 'not requested',
  },
  manual_fleetgraph_run_trace_url_present: {
    ok: args.runFleetGraph ? Boolean(manualRunBody?.trace_url) : true,
    detail: args.runFleetGraph ? manualRunBody?.trace_url || '<missing>' : 'not requested',
  },
  openai_configured: {
    ok: statusBody.openai_configured === true,
  },
  langsmith_configured: {
    ok: statusBody.langsmith_configured === true,
  },
  scheduler_enabled: {
    ok: statusBody.scheduler_enabled === true,
  },
  polling_effective: {
    ok: statusBody.effective_polling_enabled === true,
  },
  recent_trace_url_present: {
    ok: tracedRuns.length > 0,
    detail: `${tracedRuns.length} recent traced run(s)`,
  },
  expected_commit_matches: {
    ok: expectedCommit ? healthCommit === expectedCommit : true,
    detail: expectedCommit ? `expected ${expectedCommit}, observed ${healthCommit || '<missing>'}` : 'no expected commit provided',
  },
};

const evidence = {
  generated_at: new Date().toISOString(),
  target: {
    base_url: baseUrl,
    app_url: appUrl,
    health_url: healthUrl,
    fleetgraph_run_url: runUrl,
    fleetgraph_status_url: statusUrl,
  },
  expected_commit: expectedCommit,
  checks,
  health: health.body ?? { status: health.status, body_excerpt: health.body_excerpt, error: health.error },
  manual_fleetgraph_run: manualRun
    ? {
        status: manualRun.status,
        body: manualRun.body ?? null,
        body_excerpt: manualRun.body_excerpt ?? null,
        error: manualRun.error ?? null,
      }
    : null,
  fleetgraph_status: {
    openai_configured: statusBody.openai_configured ?? null,
    langsmith_configured: statusBody.langsmith_configured ?? null,
    scheduler_enabled: statusBody.scheduler_enabled ?? null,
    polling_enabled: statusBody.polling_enabled ?? null,
    effective_polling_enabled: statusBody.effective_polling_enabled ?? null,
    model: statusBody.model ?? null,
    scheduler_concurrency: statusBody.scheduler_concurrency ?? null,
    trace_sharing_enabled: statusBody.trace_sharing_enabled ?? null,
    recent_runs: Array.isArray(statusBody.recent_runs)
      ? statusBody.recent_runs.map((run) => ({
          id: run.id ?? null,
          trigger_type: run.trigger_type ?? null,
          trigger_source: run.trigger_source ?? null,
          status: run.status ?? null,
          branch: run.branch ?? null,
          trace_url: run.trace_url ?? null,
          created_at: run.created_at ?? null,
          completed_at: run.completed_at ?? null,
        }))
      : [],
  },
};

await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

const failed = Object.entries(checks).filter(([, check]) => !check.ok);
if (failed.length > 0) {
  console.error(`FleetGraph deployment evidence failed. Wrote ${outputPath}`);
  for (const [name, check] of failed) {
    console.error(`- ${name}${check.detail ? `: ${check.detail}` : ''}`);
  }
  process.exit(1);
}

console.log(`FleetGraph deployment evidence passed. Wrote ${outputPath}`);

function parseArgs(argv: string[]) {
  const parsed: {
    help: boolean;
    runFleetGraph: boolean;
    url?: string;
    out?: string;
    expectedCommit?: string;
  } = { help: false, runFleetGraph: false };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--run-fleetgraph') {
      parsed.runFleetGraph = true;
    } else if (arg === '--url' && next) {
      parsed.url = next;
      i += 1;
    } else if (arg === '--out' && next) {
      parsed.out = next;
      i += 1;
    } else if (arg === '--expected-commit' && next) {
      parsed.expectedCommit = next;
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return parsed;
}

function normalizeBaseUrl(value: string | undefined): string | null {
  if (!value) return null;
  const url = new URL(value);
  url.pathname = url.pathname.replace(/\/+$/, '');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

async function fetchEvidence(
  url: string,
  headers: Record<string, string> = {},
  init: RequestInit = {}
): Promise<FetchEvidence> {
  try {
    const response = await fetch(url, { ...init, headers: { ...(init.headers || {}), ...headers } });
    const contentType = response.headers.get('content-type');
    const text = await response.text();
    const parsedBody = contentType?.includes('application/json') ? tryParseJson(text) : undefined;

    return {
      ok: response.ok,
      status: response.status,
      content_type: contentType,
      ...(parsedBody !== undefined ? { body: parsedBody } : { body_excerpt: text.slice(0, 500) }),
    };
  } catch (error) {
    return {
      ok: false,
      status: null,
      content_type: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function printHelp() {
  console.log(`Usage: pnpm --filter @ship/api fleetgraph:deployment-evidence -- --url https://ship.example.com

Required environment:
  SHIP_API_TOKEN or FLEETGRAPH_API_TOKEN

Optional:
  FLEETGRAPH_DEPLOYMENT_URL / SHIP_DEPLOYMENT_URL / SHIP_APP_URL
  FLEETGRAPH_DEPLOYMENT_EVIDENCE_PATH
  SHIP_EXPECTED_COMMIT

Flags:
  --run-fleetgraph   Trigger POST /api/fleetgraph/run before reading status.

The API token is sent as a Bearer token but never written to the evidence artifact.`);
}
