type DatabaseSslConfig = false | { rejectUnauthorized: boolean };

const disabledValues = new Set(['0', 'false', 'no', 'off', 'disable', 'disabled']);
const insecureTlsValues = new Set(['1', 'true', 'yes', 'on', 'require', 'prefer']);
const verifiedTlsValues = new Set(['verify-ca', 'verify-full']);

export function getDatabaseSslConfig(): DatabaseSslConfig {
  const mode = (process.env.PGSSLMODE ?? process.env.DATABASE_SSL ?? '').trim().toLowerCase();

  if (disabledValues.has(mode)) return false;
  if (insecureTlsValues.has(mode)) return { rejectUnauthorized: false };
  if (verifiedTlsValues.has(mode)) return { rejectUnauthorized: true };

  return process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false;
}
