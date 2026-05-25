import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { withPgPool } from './db.js';

async function main(): Promise<void> {
  const databaseUrl = valueFor(process.argv.slice(2), 'db-url') ?? process.env.AUDIT_INDEX_DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('AUDIT_INDEX_DATABASE_URL or --db-url is required to migrate the audit index database.');
  }
  const repoRoot = path.resolve(valueFor(process.argv.slice(2), 'repo-root') ?? process.env.INIT_CWD ?? findRepoRoot(process.cwd()));
  const migrationsDir = path.resolve(repoRoot, valueFor(process.argv.slice(2), 'migrations-dir') ?? 'audit/db/migrations');

  await withPgPool(databaseUrl, async (pool) => {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS audit_schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    const appliedResult = await pool.query<{ version: string }>('SELECT version FROM audit_schema_migrations');
    const applied = new Set(appliedResult.rows.map((row) => row.version));
    const migrationFiles = (await fsp.readdir(migrationsDir))
      .filter((file) => file.endsWith('.sql'))
      .sort();

    for (const file of migrationFiles) {
      const version = file.replace(/\.sql$/, '');
      if (applied.has(version)) continue;
      const sql = await fsp.readFile(path.join(migrationsDir, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO audit_schema_migrations (version) VALUES ($1)', [version]);
        await client.query('COMMIT');
        console.log(`applied ${file}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }
  });
}

function valueFor(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return args[index + 1];
}

function findRepoRoot(startDir: string): string {
  let current = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(current, 'audit/db/migrations'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(startDir);
    }
    current = parent;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
