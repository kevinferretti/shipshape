import { defineConfig } from '@playwright/test';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import baseConfig from '../playwright.config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const workerCount = Number(process.env.AUDIT_PLAYWRIGHT_WORKERS || 2);

export default defineConfig({
  ...baseConfig,
  testDir: path.join(repoRoot, 'e2e'),
  globalSetup: path.join(repoRoot, 'e2e/global-setup.ts'),
  forbidOnly: true,
  retries: 0,
  workers: workerCount,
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
