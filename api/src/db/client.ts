import pg from 'pg';
import { config } from 'dotenv';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { performance } from 'node:perf_hooks';
import {
  currentQueryAuditContext,
  fingerprintSql,
  recordQueryAuditEvent,
  shouldRecordQueryAuditEvent,
} from './queryAudit.js';
import { getDatabaseSslConfig } from './ssl.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Load environment variables before creating pool
config({ path: join(__dirname, '../../.env.local') });
config({ path: join(__dirname, '../../.env') });

const { Pool } = pg;

const isProduction = process.env.NODE_ENV === 'production';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Production-ready pool configuration
  max: isProduction ? 20 : 10, // Max connections (default is 10)
  idleTimeoutMillis: 30000, // Close idle connections after 30 seconds
  connectionTimeoutMillis: 2000, // Fail fast if can't connect in 2 seconds
  maxUses: 7500, // Recycle connections after 7500 queries to prevent memory leaks
  ssl: getDatabaseSslConfig(),
  // DDoS protection: Terminate queries running longer than 30 seconds
  statement_timeout: 30000, // 30 seconds max query duration
});

if (process.env.AUDIT_DB_QUERY_LOG_PATH) {
  instrumentPoolForQueryAudit(pool);
}

function instrumentPoolForQueryAudit(targetPool: pg.Pool): void {
  const originalQuery = targetPool.query.bind(targetPool) as (...args: any[]) => any;

  (targetPool as any).query = (...args: any[]) => {
    if (!shouldRecordQueryAuditEvent()) {
      return originalQuery(...args);
    }

    const startedAt = performance.now();
    const queryText = queryTextFromArgs(args);
    const params = paramsFromArgs(args);
    const callbackIndex = args.findIndex((arg) => typeof arg === 'function');

    if (callbackIndex >= 0) {
      const callback = args[callbackIndex];
      args[callbackIndex] = (error: Error | null, result: pg.QueryResult | undefined) => {
        recordQuery(startedAt, queryText, params, error, result);
        callback(error, result);
      };
      return originalQuery(...args);
    }

    const result = originalQuery(...args);
    if (result && typeof result.then === 'function') {
      return result.then(
        (queryResult: pg.QueryResult) => {
          recordQuery(startedAt, queryText, params, null, queryResult);
          return queryResult;
        },
        (error: Error) => {
          recordQuery(startedAt, queryText, params, error, null);
          throw error;
        }
      );
    }

    recordQuery(startedAt, queryText, params, null, null);
    return result;
  };
}

function recordQuery(
  startedAt: number,
  queryText: string,
  params: unknown[],
  error: Error | null,
  result: pg.QueryResult | null | undefined
): void {
  const context = currentQueryAuditContext();
  const captureParams = process.env.AUDIT_DB_QUERY_CAPTURE_PARAMS === '1';

  recordQueryAuditEvent({
    timestamp: new Date().toISOString(),
    flow_id: context?.flowId ?? null,
    request_id: context?.requestId ?? null,
    method: context?.method ?? null,
    path: context?.path ?? null,
    query_text: queryText,
    fingerprint: fingerprintSql(queryText),
    parameter_count: params.length,
    ...(captureParams ? { params: params.map(serializeParam) } : {}),
    duration_ms: Math.round((performance.now() - startedAt) * 1000) / 1000,
    row_count: typeof result?.rowCount === 'number' ? result.rowCount : null,
    status: error ? 'error' : 'ok',
    error: error ? String(error.message || error) : null,
  });
}

function queryTextFromArgs(args: any[]): string {
  const query = args[0];
  if (typeof query === 'string') return query;
  if (query && typeof query.text === 'string') return query.text;
  return '<unknown query shape>';
}

function paramsFromArgs(args: any[]): unknown[] {
  const query = args[0];
  if (Array.isArray(args[1])) return args[1];
  if (query && Array.isArray(query.values)) return query.values;
  return [];
}

function serializeParam(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return { type: 'Buffer', byte_length: value.length };
  if (Array.isArray(value)) return value.map(serializeParam);
  if (typeof value === 'object') return value;
  return value;
}

// Graceful shutdown - close pool connections on process termination
process.on('SIGTERM', async () => {
  console.log('SIGTERM received, closing database pool...');
  await pool.end();
  console.log('Database pool closed');
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('SIGINT received, closing database pool...');
  await pool.end();
  console.log('Database pool closed');
  process.exit(0);
});

export { pool };
