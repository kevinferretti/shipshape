import { afterEach, describe, expect, it } from 'vitest';
import { useSecureCookies } from './cookies.js';
import { getDatabaseSslConfig } from '../db/ssl.js';

const envKeys = [
  'NODE_ENV',
  'SESSION_COOKIE_SECURE',
  'COOKIE_SECURE',
  'PGSSLMODE',
  'DATABASE_SSL',
] as const;

const originalEnv = new Map(envKeys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of envKeys) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

function setEnv(key: (typeof envKeys)[number], value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

describe('runtime environment config', () => {
  it('defaults secure cookies to production only', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('SESSION_COOKIE_SECURE', undefined);
    setEnv('COOKIE_SECURE', undefined);
    expect(useSecureCookies()).toBe(true);

    setEnv('NODE_ENV', 'test');
    expect(useSecureCookies()).toBe(false);
  });

  it('allows cookie security to be overridden explicitly', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('SESSION_COOKIE_SECURE', 'false');
    expect(useSecureCookies()).toBe(false);

    setEnv('NODE_ENV', 'test');
    setEnv('SESSION_COOKIE_SECURE', undefined);
    setEnv('COOKIE_SECURE', 'yes');
    expect(useSecureCookies()).toBe(true);
  });

  it('defaults database TLS to production only', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('PGSSLMODE', undefined);
    setEnv('DATABASE_SSL', undefined);
    expect(getDatabaseSslConfig()).toEqual({ rejectUnauthorized: false });

    setEnv('NODE_ENV', 'test');
    expect(getDatabaseSslConfig()).toBe(false);
  });

  it('supports explicit database SSL modes', () => {
    setEnv('NODE_ENV', 'production');
    setEnv('PGSSLMODE', 'disable');
    expect(getDatabaseSslConfig()).toBe(false);

    setEnv('PGSSLMODE', 'verify-full');
    expect(getDatabaseSslConfig()).toEqual({ rejectUnauthorized: true });

    setEnv('PGSSLMODE', undefined);
    setEnv('DATABASE_SSL', 'require');
    expect(getDatabaseSslConfig()).toEqual({ rejectUnauthorized: false });
  });
});
