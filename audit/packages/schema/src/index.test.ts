import { describe, expect, it } from 'vitest';
import {
  parseArtifactIndex,
  parseComparabilityReport,
  parseNormalizedAuditRun,
  parseRequirementReport,
  parseRunManifest,
} from './index.js';

const manifest = {
  run_id: 'static-2026-05-23T00-00-00Z-cafebabe',
  phase: 'baseline',
  suite: 'static',
  timestamp: '2026-05-23T00:00:00.000Z',
  git_sha: 'cafebabecafebabecafebabecafebabecafebabe',
  branch: 'codex/audit-platform-implementation',
  dirty_worktree: false,
  audit_contract_version: '1.0.0',
  audit_contract_hash: 'abc123',
  tool_versions: {
    node: { available: true, value: 'v20.0.0', error: null },
  },
};

const requirementReport = {
  suite: 'static',
  status: 'complete',
  categories: [
    {
      category: 'type_safety',
      status: 'complete',
      values: {
        total_any_types: 10,
        strict_mode_enabled: true,
      },
      missing_fields: [],
    },
  ],
};

const artifactIndex = {
  artifacts: [
    {
      path: 'manifest.json',
      sha256: 'abc123',
      size_bytes: 100,
      retention_class: 'long',
      suite_owner: 'static',
      redaction_status: 'sanitized',
    },
  ],
};

const comparability = {
  suite: 'static',
  phase: 'baseline',
  comparable: 'baseline-only',
  differences: [],
  notes: ['Baseline run establishes the comparison anchor.'],
};

describe('audit schema validators', () => {
  it('accepts the current harness file shapes', () => {
    expect(parseRunManifest(manifest).run_id).toBe(manifest.run_id);
    expect(parseRequirementReport(requirementReport).categories[0]?.category).toBe('type_safety');
    expect(parseArtifactIndex(artifactIndex).artifacts[0]?.path).toBe('manifest.json');
    expect(parseComparabilityReport(comparability).comparable).toBe('baseline-only');
  });

  it('rejects malformed required normalized fields', () => {
    expect(() => parseRunManifest({ ...manifest, run_id: '' })).toThrow();
    expect(() => parseArtifactIndex({ artifacts: [{ path: '' }] })).toThrow();
  });

  it('accepts a complete normalized platform run', () => {
    const normalized = {
      run: {
        run_id: manifest.run_id,
        phase: 'baseline',
        suite: 'static',
        category: 'type_safety',
        status: 'completed',
        created_at: manifest.timestamp,
        git_sha: manifest.git_sha,
        branch: manifest.branch,
        audit_contract_version: manifest.audit_contract_version,
        audit_contract_hash: manifest.audit_contract_hash,
        llm_status: 'pending',
        manifest,
      },
      suites: [
        {
          run_id: manifest.run_id,
          suite: 'static',
          category: 'type_safety',
          status: 'complete',
          manifest_excerpt: { git_sha: manifest.git_sha },
          metric_count: 2,
          artifact_count: 1,
          methodology_artifact_ref: 'methodology.md',
          evidence_pack_ref: 'evidence-pack.json',
          incomplete_reasons: [],
        },
      ],
      metrics: [
        {
          id: 'type_safety.total_any_types',
          run_id: manifest.run_id,
          suite: 'static',
          category: 'type_safety',
          label: 'total_any_types',
          value: 10,
          dimensions: {},
          artifact_refs: ['metrics.json'],
        },
      ],
      artifacts: [
        {
          run_id: manifest.run_id,
          suite: 'static',
          category: 'type_safety',
          path: 'manifest.json',
          sha256: 'abc123',
          size_bytes: 100,
          retention_class: 'long',
          suite_owner: 'static',
          redaction_status: 'sanitized',
          local_path: 'audit/artifacts/baseline/static/manifest.json',
        },
      ],
      requirement_rows: [
        {
          run_id: manifest.run_id,
          suite: 'static',
          category: 'type_safety',
          field: 'total_any_types',
          status: 'complete',
          value: 10,
        },
      ],
      comparability,
      evidence_packs: [
        {
          id: `${manifest.run_id}:type_safety`,
          run_id: manifest.run_id,
          suite: 'static',
          category: 'type_safety',
          generated_at: manifest.timestamp,
          methodology_ref: 'methodology.md',
          metric_refs: ['type_safety.total_any_types'],
          artifact_refs: ['metrics.json'],
          requirement_fields: [
            {
              run_id: manifest.run_id,
              suite: 'static',
              category: 'type_safety',
              field: 'total_any_types',
              status: 'complete',
              value: 10,
            },
          ],
          evidence: {
            status: 'complete',
          },
        },
      ],
      findings: [],
      severity_rankings: [],
    };

    expect(parseNormalizedAuditRun(normalized).run.status).toBe('completed');
  });
});
