import pg from 'pg';
import { NormalizedAuditRun } from '@ship/audit-schema';

const { Pool } = pg;

export async function withPgPool<T>(databaseUrl: string, callback: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: pgSslConfig(),
  });
  try {
    return await callback(pool);
  } finally {
    await pool.end();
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

export async function writeNormalizedRun(pool: pg.Pool, normalized: NormalizedAuditRun): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO audit_runs (
        run_id, phase, suite, category, status, created_at, git_sha, branch,
        audit_contract_version, audit_contract_hash, llm_status, manifest, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
      ON CONFLICT (run_id) DO UPDATE SET
        phase = EXCLUDED.phase,
        suite = EXCLUDED.suite,
        category = EXCLUDED.category,
        status = EXCLUDED.status,
        created_at = EXCLUDED.created_at,
        git_sha = EXCLUDED.git_sha,
        branch = EXCLUDED.branch,
        audit_contract_version = EXCLUDED.audit_contract_version,
        audit_contract_hash = EXCLUDED.audit_contract_hash,
        llm_status = EXCLUDED.llm_status,
        manifest = EXCLUDED.manifest,
        updated_at = now()`,
      [
        normalized.run.run_id,
        normalized.run.phase,
        normalized.run.suite,
        normalized.run.category,
        normalized.run.status,
        normalized.run.created_at,
        normalized.run.git_sha ?? null,
        normalized.run.branch ?? null,
        normalized.run.audit_contract_version ?? null,
        normalized.run.audit_contract_hash ?? null,
        normalized.run.llm_status,
        JSON.stringify(normalized.run.manifest),
      ]
    );

    await client.query('DELETE FROM audit_suites WHERE run_id = $1', [normalized.run.run_id]);
    for (const suite of normalized.suites) {
      await client.query(
        `INSERT INTO audit_suites (
          run_id, suite, category, status, manifest_excerpt, metric_count, artifact_count,
          methodology_artifact_ref, evidence_pack_ref, incomplete_reasons
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          suite.run_id,
          suite.suite,
          suite.category,
          suite.status,
          JSON.stringify(suite.manifest_excerpt),
          suite.metric_count,
          suite.artifact_count,
          suite.methodology_artifact_ref ?? null,
          suite.evidence_pack_ref ?? null,
          suite.incomplete_reasons,
        ]
      );
    }

    await client.query('DELETE FROM audit_metrics WHERE run_id = $1', [normalized.run.run_id]);
    for (const metric of normalized.metrics) {
      await client.query(
        `INSERT INTO audit_metrics (
          run_id, metric_id, suite, category, label, unit, value, dimensions, artifact_refs
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          metric.run_id,
          metric.id,
          metric.suite,
          metric.category,
          metric.label,
          metric.unit ?? null,
          JSON.stringify(metric.value),
          JSON.stringify(metric.dimensions),
          metric.artifact_refs,
        ]
      );
    }

    await client.query('DELETE FROM audit_artifacts WHERE run_id = $1', [normalized.run.run_id]);
    for (const artifact of normalized.artifacts) {
      await client.query(
        `INSERT INTO audit_artifacts (
          run_id, path, suite, category, sha256, size_bytes, retention_class, suite_owner,
          redaction_status, local_path, object_key, s3_uri, content_type, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          artifact.run_id,
          artifact.path,
          artifact.suite,
          artifact.category ?? null,
          artifact.sha256 ?? null,
          artifact.size_bytes ?? null,
          artifact.retention_class,
          artifact.suite_owner ?? null,
          artifact.redaction_status,
          artifact.local_path ?? null,
          artifact.object_key ?? null,
          artifact.s3_uri ?? null,
          artifact.content_type ?? null,
          JSON.stringify(artifact),
        ]
      );
    }

    await client.query('DELETE FROM audit_requirement_rows WHERE run_id = $1', [normalized.run.run_id]);
    for (const row of normalized.requirement_rows) {
      await client.query(
        `INSERT INTO audit_requirement_rows (
          run_id, suite, category, field, status, value, missing_reason
        ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          row.run_id,
          row.suite,
          row.category,
          row.field,
          row.status,
          row.value === undefined ? null : JSON.stringify(row.value),
          row.missing_reason ?? null,
        ]
      );
    }

    await client.query('DELETE FROM audit_comparability WHERE run_id = $1', [normalized.run.run_id]);
    await client.query(
      `INSERT INTO audit_comparability (run_id, suite, status, report)
       VALUES ($1, $2, $3, $4)`,
      [
        normalized.run.run_id,
        normalized.run.suite,
        normalized.comparability.overall_status ?? normalized.comparability.comparable ?? 'not_compared',
        JSON.stringify(normalized.comparability),
      ]
    );

    await client.query('DELETE FROM audit_evidence_packs WHERE run_id = $1', [normalized.run.run_id]);
    for (const pack of normalized.evidence_packs) {
      await client.query(
        `INSERT INTO audit_evidence_packs (
          run_id, evidence_pack_id, suite, category, generated_at, methodology_ref,
          metric_refs, artifact_refs, evidence
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          pack.run_id,
          pack.id,
          pack.suite,
          pack.category,
          pack.generated_at,
          pack.methodology_ref ?? null,
          pack.metric_refs,
          pack.artifact_refs,
          JSON.stringify(pack),
        ]
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
