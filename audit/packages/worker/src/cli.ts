import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import pg from 'pg';
import {
  EvidencePack,
  Finding,
  findingSchema,
  NormalizedAuditRun,
  SeverityRanking,
  severityRankingSchema,
} from '@ship/audit-schema';

const { Pool } = pg;

interface WorkerOptions {
  runId?: string;
  suite?: string;
  provider?: string;
  modelId?: string;
  dbUrl?: string;
  localIndexDir: string;
  dryRun: boolean;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (!options.runId) {
    throw new Error('--run-id is required for deterministic finding synthesis.');
  }

  const store: FindingStore = options.dbUrl ? new PgFindingStore(options.dbUrl) : new LocalFindingStore(options.localIndexDir);
  try {
    const evidencePacks = await store.loadEvidencePacks(options.runId, options.suite);
    if (evidencePacks.length === 0) {
      throw new Error(`No evidence packs found for run ${options.runId}. Run ingestion before finding synthesis.`);
    }

    if (!options.provider) {
      if (!options.dryRun) await store.writeNotConfigured(options.runId);
      console.log(JSON.stringify({
        run_id: options.runId,
        llm_status: 'not_configured',
        reason: 'AUDIT_LLM_PROVIDER was not configured.',
      }, null, 2));
      return;
    }

    const findings: Finding[] = [];
    const rankings: SeverityRanking[] = [];
    for (const evidencePack of evidencePacks) {
      const result = await synthesizeFindings(options, evidencePack);
      findings.push(...result.findings);
      rankings.push(...result.rankings);
    }

    if (!options.dryRun) {
      await store.writeFindings(options.runId, findings, rankings);
    }

    console.log(JSON.stringify({
      run_id: options.runId,
      llm_status: 'completed',
      findings: findings.length,
      severity_rankings: rankings.length,
      dry_run: options.dryRun,
    }, null, 2));
  } finally {
    await store.close?.();
  }
}

async function synthesizeFindings(options: WorkerOptions, evidencePack: EvidencePack): Promise<{
  findings: Finding[];
  rankings: SeverityRanking[];
}> {
  if (options.provider !== 'bedrock') {
    throw new Error(`Unsupported AUDIT_LLM_PROVIDER: ${options.provider}. Supported provider: bedrock.`);
  }
  if (!options.modelId) {
    throw new Error('AUDIT_LLM_MODEL_ID or --model-id is required when AUDIT_LLM_PROVIDER=bedrock.');
  }

  const prompt = buildPrompt(evidencePack);
  const promptHash = crypto.createHash('sha256').update(prompt).digest('hex');
  const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? process.env.AUDIT_AWS_REGION });
  const response = await client.send(new ConverseCommand({
    modelId: options.modelId,
    messages: [{
      role: 'user',
      content: [{ text: prompt }],
    }],
    inferenceConfig: {
      maxTokens: 4000,
      temperature: 0,
    },
  }));
  const text = response.output?.message?.content
    ?.map((part) => part.text ?? '')
    .join('')
    .trim();
  if (!text) {
    throw new Error('LLM provider returned an empty finding response.');
  }
  const parsed = parseJsonObject(text) as { findings?: Array<Record<string, unknown>> };
  const generatedAt = new Date().toISOString();
  const rawFindings = parsed.findings ?? [];
  const findings = rawFindings.map((raw, index) => findingSchema.parse({
    id: String(raw.id ?? `${evidencePack.run_id}:${evidencePack.category}:${index + 1}`),
    run_id: evidencePack.run_id,
    suite: evidencePack.suite,
    category: evidencePack.category,
    title: raw.title,
    summary: raw.summary,
    severity: raw.severity,
    rank: Number(raw.rank ?? index + 1),
    evidence_refs: raw.evidence_refs ?? evidencePack.artifact_refs,
    metric_refs: raw.metric_refs ?? evidencePack.metric_refs,
    recommendation: raw.recommendation,
    llm_model: options.modelId,
    llm_prompt_hash: promptHash,
    generated_at: generatedAt,
  }));
  const rankings = findings.map((finding) => severityRankingSchema.parse({
    run_id: finding.run_id,
    suite: finding.suite,
    finding_id: finding.id,
    severity: finding.severity,
    rank: finding.rank,
    impact_rationale: String(rawFindings.find((raw) => raw.id === finding.id)?.impact_rationale ?? finding.summary),
  }));

  return { findings, rankings };
}

function buildPrompt(evidencePack: EvidencePack): string {
  return [
    'You are generating ShipShape audit findings from deterministic evidence only.',
    'Do not invent metric values, artifact names, reproduction steps, or requirement status.',
    'Use only the evidence JSON below. If evidence is insufficient for actionable findings, return an empty findings array.',
    'Return strict JSON with this shape:',
    '{"findings":[{"id":"string","title":"string","summary":"string","severity":"critical|high|medium|low|info","rank":1,"evidence_refs":["artifact"],"metric_refs":["metric"],"recommendation":"string","impact_rationale":"string"}]}',
    '',
    JSON.stringify(evidencePack, null, 2),
  ].join('\n');
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const json = trimmed.startsWith('{')
    ? trimmed
    : trimmed.slice(trimmed.indexOf('{'), trimmed.lastIndexOf('}') + 1);
  if (!json) throw new Error('LLM response did not contain a JSON object.');
  return JSON.parse(json);
}

interface FindingStore {
  loadEvidencePacks(runId: string, suite?: string): Promise<EvidencePack[]>;
  writeNotConfigured(runId: string): Promise<void>;
  writeFindings(runId: string, findings: Finding[], rankings: SeverityRanking[]): Promise<void>;
  close?(): Promise<void>;
}

class PgFindingStore implements FindingStore {
  private readonly pool: pg.Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      ssl: pgSslConfig(),
    });
  }

  async loadEvidencePacks(runId: string, suite?: string): Promise<EvidencePack[]> {
    const result = await this.pool.query<{ evidence: EvidencePack }>(
      `SELECT evidence
       FROM audit_evidence_packs
       WHERE run_id = $1 AND ($2::TEXT IS NULL OR suite = $2)
       ORDER BY suite, category`,
      [runId, suite ?? null]
    );
    return result.rows.map((row) => row.evidence);
  }

  async writeNotConfigured(runId: string): Promise<void> {
    await this.pool.query('UPDATE audit_runs SET llm_status = $2, updated_at = now() WHERE run_id = $1', [runId, 'not_configured']);
  }

  async writeFindings(runId: string, findings: Finding[], rankings: SeverityRanking[]): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM audit_llm_findings WHERE run_id = $1', [runId]);
      await client.query('DELETE FROM audit_llm_severity_rankings WHERE run_id = $1', [runId]);
      for (const finding of findings) {
        await client.query(
          `INSERT INTO audit_llm_findings (
            run_id, finding_id, suite, category, title, summary, severity, rank,
            evidence_refs, metric_refs, recommendation, llm_model, llm_prompt_hash,
            generated_at, raw_finding
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
          [
            finding.run_id,
            finding.id,
            finding.suite,
            finding.category,
            finding.title,
            finding.summary,
            finding.severity,
            finding.rank,
            finding.evidence_refs,
            finding.metric_refs,
            finding.recommendation,
            finding.llm_model ?? null,
            finding.llm_prompt_hash ?? null,
            finding.generated_at,
            JSON.stringify(finding),
          ]
        );
      }
      for (const ranking of rankings) {
        await client.query(
          `INSERT INTO audit_llm_severity_rankings (
            run_id, suite, finding_id, severity, rank, impact_rationale
          ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [ranking.run_id, ranking.suite, ranking.finding_id, ranking.severity, ranking.rank, ranking.impact_rationale]
        );
      }
      await client.query('UPDATE audit_runs SET llm_status = $2, updated_at = now() WHERE run_id = $1', [runId, 'completed']);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      await client.query('UPDATE audit_runs SET llm_status = $2, updated_at = now() WHERE run_id = $1', [runId, 'failed']);
      throw error;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function pgSslConfig(): pg.PoolConfig['ssl'] {
  const mode = (process.env.AUDIT_INDEX_DATABASE_SSL ?? process.env.PGSSLMODE ?? '').toLowerCase();
  if (['1', 'true', 'require', 'prefer', 'verify-ca', 'verify-full'].includes(mode)) {
    return { rejectUnauthorized: false };
  }
  if (['0', 'false', 'disable'].includes(mode)) {
    return false;
  }
  return process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;
}

class LocalFindingStore implements FindingStore {
  constructor(private readonly localIndexDir: string) {}

  async loadEvidencePacks(runId: string, suite?: string): Promise<EvidencePack[]> {
    const normalized = await this.readRun(runId);
    return normalized.evidence_packs.filter((pack) => !suite || pack.suite === suite);
  }

  async writeNotConfigured(runId: string): Promise<void> {
    const normalized = await this.readRun(runId);
    normalized.run.llm_status = 'not_configured';
    await this.writeRun(normalized);
  }

  async writeFindings(runId: string, findings: Finding[], rankings: SeverityRanking[]): Promise<void> {
    const normalized = await this.readRun(runId);
    normalized.run.llm_status = 'completed';
    normalized.findings = findings;
    normalized.severity_rankings = rankings;
    await this.writeRun(normalized);
  }

  private async readRun(runId: string): Promise<NormalizedAuditRun> {
    const filePath = path.join(this.localIndexDir, 'runs', `${runId}.json`);
    return JSON.parse(await fsp.readFile(filePath, 'utf8')) as NormalizedAuditRun;
  }

  private async writeRun(normalized: NormalizedAuditRun): Promise<void> {
    const filePath = path.join(this.localIndexDir, 'runs', `${normalized.run.run_id}.json`);
    await fsp.writeFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  }
}

function parseArgs(args: string[]): WorkerOptions {
  const repoRoot = path.resolve(valueFor(args, 'repo-root') ?? process.env.INIT_CWD ?? process.cwd());
  return {
    runId: valueFor(args, 'run-id') ?? process.env.AUDIT_RUN_ID,
    suite: valueFor(args, 'suite') ?? process.env.AUDIT_SUITE,
    provider: valueFor(args, 'provider') ?? process.env.AUDIT_LLM_PROVIDER,
    modelId: valueFor(args, 'model-id') ?? process.env.AUDIT_LLM_MODEL_ID,
    dbUrl: valueFor(args, 'db-url') ?? process.env.AUDIT_INDEX_DATABASE_URL,
    localIndexDir: path.resolve(repoRoot, valueFor(args, 'local-index-dir') ?? process.env.AUDIT_LOCAL_INDEX_DIR ?? 'audit/index/local'),
    dryRun: hasFlag(args, 'dry-run') || process.env.AUDIT_WORKER_DRY_RUN === '1',
  };
}

function valueFor(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
