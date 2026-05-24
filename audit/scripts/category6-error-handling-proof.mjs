import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(__filename), '../..');

const phase = getArg('phase', 'category6-before');
const webBaseUrl = getArg('web-url', process.env.AUDIT_WEB_BASE_URL || 'http://127.0.0.1:5174').replace(/\/$/, '');
const apiBaseUrl = getArg('api-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3002').replace(/\/$/, '');
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const gitSha = safeGitSha();
const runDir = path.join(repoRoot, 'audit', 'artifacts', phase, `category6-error-handling-${timestamp}-${gitSha}`);
const screenshotDir = path.join(runDir, 'screenshots');
mkdirSync(screenshotDir, { recursive: true });

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1280, height: 720 },
});
context.setDefaultTimeout(15_000);

try {
  await context.addInitScript(() => {
    localStorage.setItem('ship:disableActionItemsModal', 'true');
  });

  const page = await context.newPage();
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push(message.text().slice(0, 500));
    }
  });

  await login(page);

  const titleAutosave = await runTitleAutosaveScenario(page);
  const bulkIssueDelete = await runBulkIssueDeleteScenario(page);
  const malformedDocumentRoute = await runMalformedDocumentRouteScenario(page);

  const report = {
    phase,
    generated_at: new Date().toISOString(),
    git_sha: gitSha,
    conditions: {
      web_base_url: webBaseUrl,
      api_base_url: apiBaseUrl,
      viewport: { width: 1280, height: 720 },
      account: 'dev@ship.local',
    },
    scenarios: {
      title_autosave_failure: titleAutosave,
      bulk_issue_delete_partial_failure: bulkIssueDelete,
      malformed_document_route: malformedDocumentRoute,
    },
    console_errors: consoleErrors,
  };

  writeFileSync(path.join(runDir, 'category6-error-handling-proof.json'), JSON.stringify(report, null, 2));
  console.log(`Category 6 error-handling proof complete: ${path.relative(process.cwd(), runDir)}`);
} finally {
  await browser.close();
}

async function login(page) {
  await page.goto(`${webBaseUrl}/login`, { waitUntil: 'domcontentloaded' });
  const csrf = await page.request.get(`${apiBaseUrl}/api/csrf-token`);
  const { token } = await csrf.json();
  const loginResponse = await page.request.post(`${apiBaseUrl}/api/auth/login`, {
    headers: { 'x-csrf-token': token },
    data: { email: 'dev@ship.local', password: 'admin123' },
  });
  if (!loginResponse.ok()) {
    throw new Error(`Login failed with HTTP ${loginResponse.status()}`);
  }
  const storage = await page.request.storageState();
  await page.context().addCookies(storage.cookies);
}

async function createDocument(page, title) {
  const csrf = await page.request.get(`${apiBaseUrl}/api/csrf-token`);
  const { token } = await csrf.json();
  const response = await page.request.post(`${apiBaseUrl}/api/documents`, {
    headers: { 'x-csrf-token': token },
    data: {
      title,
      document_type: 'wiki',
      visibility: 'workspace',
    },
  });
  if (!response.ok()) {
    throw new Error(`Document creation failed with HTTP ${response.status()}`);
  }
  return response.json();
}

async function fetchDocument(page, id) {
  const response = await page.request.get(`${apiBaseUrl}/api/documents/${id}`);
  return {
    status: response.status(),
    body: await response.json().catch(async () => ({ raw: await response.text() })),
  };
}

async function runTitleAutosaveScenario(page) {
  const originalTitle = `Cat6 Autosave ${Date.now()}`;
  const attemptedTitle = `${originalTitle} - unsaved`;
  const doc = await createDocument(page, originalTitle);

  await page.route(`${apiBaseUrl}/api/documents/${doc.id}`, async (route) => {
    if (route.request().method() === 'PATCH') {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Simulated title save outage' }),
      });
      return;
    }
    await route.continue();
  });

  await page.goto(`${webBaseUrl}/documents/${doc.id}`, { waitUntil: 'networkidle' });
  const titleInput = page.getByPlaceholder('Untitled');
  await titleInput.fill(attemptedTitle);

  await page.waitForTimeout(7_500);
  const statusText = await page.getByTestId('sync-status').innerText().catch(() => '');
  const toastText = await visibleToastText(page);
  const databaseDocument = await fetchDocument(page, doc.id);
  const screenshot = await takeScreenshot(page, 'title-autosave-failure.png');

  await page.unroute(`${apiBaseUrl}/api/documents/${doc.id}`);

  return {
    reproduction_steps: [
      'Create a wiki document.',
      'Open the document editor.',
      'Force PATCH /api/documents/:id to return HTTP 503.',
      'Change the title and wait for autosave retries to finish.',
    ],
    attempted_title: attemptedTitle,
    visible_title: await titleInput.inputValue(),
    persisted_title: databaseDocument.body?.title ?? null,
    status_text: normalizeText(statusText),
    toast_text: normalizeText(toastText),
    screenshot,
  };
}

async function runBulkIssueDeleteScenario(page) {
  await page.goto(`${webBaseUrl}/issues`, { waitUntil: 'networkidle' });
  const checkboxes = page.getByRole('checkbox');
  await checkboxes.nth(0).click();
  await checkboxes.nth(1).click();

  await page.route(`${apiBaseUrl}/api/issues/bulk`, async (route) => {
    const requestBody = route.request().postDataJSON();
    const ids = Array.isArray(requestBody?.ids) ? requestBody.ids : [];
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        updated: [],
        failed: ids.map((id) => ({ id, error: 'Simulated concurrent delete failure' })),
      }),
    });
  });

  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForTimeout(1_000);
  const toastText = await visibleToastText(page);
  const screenshot = await takeScreenshot(page, 'bulk-issue-delete-partial-failure.png');

  await page.unroute(`${apiBaseUrl}/api/issues/bulk`);

  return {
    reproduction_steps: [
      'Open the issues list.',
      'Select two issues.',
      'Force POST /api/issues/bulk to return HTTP 200 with zero updated issues and two failed issue IDs.',
      'Click Delete in the bulk action bar.',
    ],
    toast_text: normalizeText(toastText),
    screenshot,
  };
}

async function runMalformedDocumentRouteScenario(page) {
  const apiResponse = await fetchDocument(page, 'not-a-uuid');
  await page.goto(`${webBaseUrl}/documents/not-a-uuid`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const pageText = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
  const screenshot = await takeScreenshot(page, 'malformed-document-route.png');

  return {
    reproduction_steps: [
      'Request GET /api/documents/not-a-uuid while authenticated.',
      'Open /documents/not-a-uuid in the web app.',
    ],
    api_status: apiResponse.status,
    api_body: apiResponse.body,
    page_text: normalizeText(pageText).slice(0, 500),
    screenshot,
  };
}

async function visibleToastText(page) {
  return page.locator('[role="alert"]').allInnerTexts().then((items) => items.join(' | ')).catch(() => '');
}

async function takeScreenshot(page, fileName) {
  const screenshotPath = path.join(screenshotDir, fileName);
  await page.screenshot({ path: screenshotPath, fullPage: true });
  return path.relative(runDir, screenshotPath).replaceAll(path.sep, '/');
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function getArg(name, defaultValue) {
  const prefix = `--${name}=`;
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  if (match) return match.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index !== -1 && process.argv[index + 1]) return process.argv[index + 1];
  return defaultValue;
}

function safeGitSha() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}
