import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeRunDirectory } from './normalize.js';

describe('normalizeRunDirectory', () => {
  it('normalizes a current harness run and marks missing deliverable cells incomplete', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'ship-audit-ingest-'));
    const runDir = path.join(root, 'audit/artifacts/baseline/static-run');
    await fsp.mkdir(runDir, { recursive: true });
    await writeJson(path.join(runDir, 'manifest.json'), {
      run_id: 'static-run',
      phase: 'baseline',
      suite: 'static',
      timestamp: '2026-05-23T00:00:00.000Z',
      git_sha: 'abc',
      branch: 'main',
      dirty_worktree: false,
      audit_contract_version: '1.0.0',
      audit_contract_hash: 'hash',
    });
    await writeJson(path.join(runDir, 'metrics.json'), {
      type_safety: {
        status: 'incomplete',
        deliverable_values: {
          total_any_types: 3,
          strict_mode_enabled: true,
        },
        missing_fields: ['top_5_violation_dense_files: no AST result was emitted'],
      },
    });
    await writeJson(path.join(runDir, 'requirement-report.json'), {
      suite: 'static',
      status: 'incomplete',
      categories: [
        {
          category: 'type_safety',
          status: 'incomplete',
          values: {
            total_any_types: 3,
            strict_mode_enabled: true,
          },
          missing_fields: ['top_5_violation_dense_files: no AST result was emitted'],
        },
      ],
    });
    await writeJson(path.join(runDir, 'comparability-report.json'), {
      suite: 'static',
      comparable: 'baseline-only',
      differences: [],
      notes: [],
    });
    await fsp.writeFile(path.join(runDir, 'methodology.md'), '# Methodology\n');
    await writeJson(path.join(runDir, 'artifact-index.json'), {
      artifacts: [
        {
          path: 'manifest.json',
          sha256: 'abc',
          size_bytes: 10,
          retention_class: 'long',
          suite_owner: 'static',
          redaction_status: 'sanitized',
        },
        {
          path: 'methodology.md',
          sha256: 'def',
          size_bytes: 10,
          retention_class: 'long',
          suite_owner: 'static',
          redaction_status: 'sanitized',
        },
      ],
    });

    const normalized = await normalizeRunDirectory({
      repoRoot: root,
      runDir,
    });

    expect(normalized.run.status).toBe('incomplete');
    expect(normalized.metrics.map((metric) => metric.id)).toContain('type_safety.total_any_types');
    expect(normalized.requirement_rows.some((row) =>
      row.field === 'top_5_violation_dense_files' &&
      row.status === 'incomplete' &&
      row.missing_reason?.includes('no AST result')
    )).toBe(true);
    expect(normalized.evidence_packs[0]?.artifact_refs).toContain('methodology.md');
  });
});

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
