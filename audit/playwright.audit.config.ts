import { defineConfig } from '@playwright/test';
import path from 'node:path';
import baseConfig from '../playwright.config';

const repoRoot = path.resolve(__dirname, '..');
const workerCount = positiveInteger(process.env.AUDIT_PLAYWRIGHT_WORKERS, 2);
const testTimeout = positiveInteger(process.env.AUDIT_PLAYWRIGHT_TEST_TIMEOUT_MS, 180000);
const expectTimeout = positiveInteger(process.env.AUDIT_PLAYWRIGHT_EXPECT_TIMEOUT_MS, 15000);
const skipGlobalSetup = process.env.AUDIT_PLAYWRIGHT_SKIP_GLOBAL_SETUP === 'true';

export default defineConfig({
  ...baseConfig,
  testDir: path.join(repoRoot, 'e2e'),
  globalSetup: skipGlobalSetup ? undefined : path.join(repoRoot, 'e2e/global-setup.ts'),
  forbidOnly: true,
  retries: 0,
  workers: workerCount,
  timeout: testTimeout,
  expect: {
    ...baseConfig.expect,
    timeout: expectTimeout,
  },
  reporter: [
    [
      'json',
      {
        outputFile:
          process.env.AUDIT_PLAYWRIGHT_JSON_OUTPUT ||
          path.join(repoRoot, 'audit/artifacts/playwright-results.json'),
      },
    ],
    [
      'html',
      {
        open: 'never',
        outputFolder:
          process.env.AUDIT_PLAYWRIGHT_HTML_OUTPUT ||
          path.join(repoRoot, 'audit/artifacts/playwright-report'),
      },
    ],
    [path.join(repoRoot, 'e2e/progress-reporter.ts')],
  ],
});

function positiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
