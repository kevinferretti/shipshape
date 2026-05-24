import path from 'node:path';
import { NormalizedAuditRun } from '@ship/audit-schema';
import { pathExists, readJsonFile, writeJsonFile } from './fs-utils.js';

export async function writeLocalIndex(indexDir: string, normalized: NormalizedAuditRun): Promise<void> {
  const runPath = path.join(indexDir, 'runs', `${normalized.run.run_id}.json`);
  await writeJsonFile(runPath, normalized);

  const indexPath = path.join(indexDir, 'index.json');
  const existing = await pathExists(indexPath)
    ? await readJsonFile<{ runs?: LocalRunSummary[] }>(indexPath)
    : { runs: [] };
  const runs = [
    summaryForRun(normalized),
    ...(existing.runs ?? []).filter((run) => run.run_id !== normalized.run.run_id),
  ].sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));

  await writeJsonFile(indexPath, { generated_at: new Date().toISOString(), runs });
}

interface LocalRunSummary {
  run_id: string;
  created_at: string;
}

function summaryForRun(normalized: NormalizedAuditRun) {
  return {
    run_id: normalized.run.run_id,
    phase: normalized.run.phase,
    suite: normalized.run.suite,
    category: normalized.run.category,
    status: normalized.run.status,
    created_at: normalized.run.created_at,
    git_sha: normalized.run.git_sha ?? null,
    branch: normalized.run.branch ?? null,
    audit_contract_hash: normalized.run.audit_contract_hash ?? null,
    llm_status: normalized.run.llm_status,
  };
}
