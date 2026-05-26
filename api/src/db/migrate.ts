#!/usr/bin/env npx ts-node
/**
 * Database migration script
 * 1. Runs schema.sql for initial table setup
 * 2. Runs numbered migration files from migrations/ folder
 * 3. Tracks completed migrations in schema_migrations table
 */
import { config } from 'dotenv';
import { readdirSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { Pool } from 'pg';
import { loadProductionSecrets } from '../config/ssm.js';

// Load .env.local for local development
config({ path: join(dirname(fileURLToPath(import.meta.url)), '../../.env.local') });

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const legacyBaselineVersion = '037_week_dashboard_model';

async function hasLegacySchemaBaseline(pool: Pool): Promise<boolean> {
  const requiredTables = [
    'audit_logs',
    'sessions',
    'oauth_state',
    'documents',
    'document_associations',
    'document_history',
    'document_snapshots',
    'api_tokens',
    'sprint_iterations',
    'issue_iterations',
    'files',
    'document_links',
    'comments',
  ];

  const tableResult = await pool.query<{ table_name: string }>(
    `
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
        AND table_name = ANY($1)
    `,
    [requiredTables]
  );
  const existingTables = new Set(tableResult.rows.map(row => row.table_name));
  if (requiredTables.some(table => !existingTables.has(table))) {
    return false;
  }

  const requiredColumns = [
    ['documents', 'visibility'],
    ['documents', 'archived_at'],
    ['documents', 'deleted_at'],
    ['documents', 'converted_to_id'],
    ['documents', 'converted_from_id'],
    ['document_history', 'automated_by'],
    ['comments', 'parent_id'],
  ];

  const columnResult = await pool.query<{ table_name: string; column_name: string }>(
    `
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = ANY($1)
    `,
    [[...new Set(requiredColumns.map(([table]) => table))]]
  );
  const existingColumns = new Set(
    columnResult.rows.map(row => `${row.table_name}.${row.column_name}`)
  );

  return requiredColumns.every(([table, column]) => existingColumns.has(`${table}.${column}`));
}

async function adoptLegacyMigrationHistory(
  pool: Pool,
  migrationFiles: string[],
  appliedMigrations: Set<string>
): Promise<number> {
  if (!(await hasLegacySchemaBaseline(pool))) {
    return 0;
  }

  const baselineVersions = migrationFiles
    .map(file => file.replace('.sql', ''))
    .filter(version => version <= legacyBaselineVersion && !appliedMigrations.has(version));

  for (const version of baselineVersions) {
    await pool.query<never>(
      'INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
      [version]
    );
    appliedMigrations.add(version);
  }

  return baselineVersions.length;
}

async function migrate() {
  await loadProductionSecrets();

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('ERROR: DATABASE_URL environment variable is not set');
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  });

  try {
    console.log('Running database migrations...');

    // Step 1: Find numbered migrations
    const migrationsDir = join(__dirname, 'migrations');
    let migrationFiles: string[] = [];

    try {
      migrationFiles = readdirSync(migrationsDir)
        .filter(f => f.endsWith('.sql'))
        .sort(); // Ensures numeric order: 001_, 002_, etc.
    } catch {
      console.log('ℹ️  No migrations directory found');
    }

    // Step 2: Create migrations tracking table
    await pool.query<never>(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ DEFAULT now()
      )
    `);

    // Step 3: Apply schema.sql only for truly empty databases. Existing databases
    // must advance through numbered migrations so failures are not hidden.
    const tableCountResult = await pool.query<{ count: number }>(`
      SELECT COUNT(*)::int AS count
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
        AND table_name <> 'schema_migrations'
    `);
    const hasApplicationTables = (tableCountResult.rows[0]?.count ?? 0) > 0;

    if (!hasApplicationTables) {
      const schemaPath = join(__dirname, 'schema.sql');
      const schema = readFileSync(schemaPath, 'utf-8');
      await pool.query(schema);
      console.log('✅ Schema snapshot applied');

      for (const file of migrationFiles) {
        const version = file.replace('.sql', '');
        await pool.query<never>(
          'INSERT INTO schema_migrations (version) VALUES ($1) ON CONFLICT (version) DO NOTHING',
          [version]
        );
      }

      console.log(`✅ Recorded ${migrationFiles.length} migration version(s) from schema snapshot`);
      return;
    }

    console.log('Existing database schema detected; skipping schema snapshot');

    // Step 4: Get list of already-applied migrations
    const appliedResult = await pool.query('SELECT version FROM schema_migrations ORDER BY version');
    const appliedMigrations = new Set(appliedResult.rows.map(r => r.version));
    const adoptedMigrations = await adoptLegacyMigrationHistory(
      pool,
      migrationFiles,
      appliedMigrations
    );
    if (adoptedMigrations > 0) {
      console.log(
        `Adopted existing schema baseline; recorded ${adoptedMigrations} legacy migration version(s)`
      );
    }

    // Step 5: Run pending migrations
    let migrationsRun = 0;
    for (const file of migrationFiles) {
      const version = file.replace('.sql', '');

      if (appliedMigrations.has(version)) {
        continue; // Already applied
      }

      console.log(`  Running migration: ${file}`);
      const migrationPath = join(migrationsDir, file);
      const migrationSql = readFileSync(migrationPath, 'utf-8');

      // Run migration in a transaction
      const client = await pool.connect();
      try {
        await client.query<never>('BEGIN');
        await client.query(migrationSql);
        await client.query<never>('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        await client.query<never>('COMMIT');
        console.log(`  ✅ ${file} applied`);
        migrationsRun++;
      } catch (err) {
        await client.query<never>('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    if (migrationsRun === 0) {
      console.log('✅ All migrations already applied');
    } else {
      console.log(`✅ ${migrationsRun} migration(s) applied successfully`);
    }

  } catch (error) {
    console.error('Database migration failed:', error);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

migrate();
