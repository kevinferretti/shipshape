import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface QueryAuditContext {
  flowId: string;
  requestId: string;
  method: string;
  path: string;
}

export interface QueryAuditEvent {
  timestamp: string;
  flow_id: string | null;
  request_id: string | null;
  method: string | null;
  path: string | null;
  query_text: string;
  fingerprint: string;
  parameter_count: number;
  params?: unknown[];
  duration_ms: number;
  row_count: number | null;
  status: 'ok' | 'error';
  error: string | null;
}

const auditContext = new AsyncLocalStorage<QueryAuditContext>();
const ensuredDirs = new Set<string>();
let warnedAboutWriteFailure = false;

export function withQueryAuditContext<T>(context: QueryAuditContext, callback: () => T): T {
  return auditContext.run(context, callback);
}

export function currentQueryAuditContext(): QueryAuditContext | undefined {
  return auditContext.getStore();
}

export function shouldRecordQueryAuditEvent(): boolean {
  if (!process.env.AUDIT_DB_QUERY_LOG_PATH) return false;
  return Boolean(currentQueryAuditContext()?.flowId) || process.env.AUDIT_DB_QUERY_LOG_ALL === '1';
}

export function recordQueryAuditEvent(event: QueryAuditEvent): void {
  const logPath = process.env.AUDIT_DB_QUERY_LOG_PATH;
  if (!logPath) return;

  try {
    const dir = dirname(logPath);
    if (!ensuredDirs.has(dir)) {
      mkdirSync(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    appendFileSync(logPath, `${JSON.stringify(event)}\n`, 'utf8');
  } catch (error) {
    if (!warnedAboutWriteFailure) {
      warnedAboutWriteFailure = true;
      console.warn('AUDIT_DB_QUERY_LOG_PATH is set, but query audit logging failed:', error);
    }
  }
}

export function fingerprintSql(sql: string): string {
  return sql
    .replace(/'(?:''|[^'])*'/g, '?')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\$\d+/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
