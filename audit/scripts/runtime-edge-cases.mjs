import path from 'node:path';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, ensureDir, getArg, listFiles, readText, repoRoot, runCommand, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'runtime';
const webBaseUrl = getArg('web-url', process.env.AUDIT_WEB_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const apiBaseUrl = getArg('api-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const { runId, runDir, git } = await createRun(phase, suite);
const screenshotDir = path.join(runDir, 'screenshots');
await ensureDir(screenshotDir);

const selectedRoutes = ['/my-week', '/docs', '/issues', '/projects', '/team/allocation', '/settings'];
let metrics;

try {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const browserEvents = attachBrowserEventCapture(page);
    await login(page, apiBaseUrl, webBaseUrl);

    const normalUsage = [];
    for (const route of selectedRoutes) {
      const url = `${webBaseUrl}${route}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const screenshotName = `${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root'}.png`;
      await page.screenshot({ path: path.join(screenshotDir, screenshotName), fullPage: true });
      normalUsage.push({ route, url, screenshot: `screenshots/${screenshotName}` });
    }

    const networkRecovery = await checkNetworkRecovery(page, context, webBaseUrl);
    const malformedRoute = await checkMalformedRoute(page, webBaseUrl);
    const throttledNavigation = await checkThrottledNavigation(page, webBaseUrl);
    const serverLogScan = scanServerLogs();
    const errorBoundaries = await scanErrorBoundaries();

    const consoleErrors = browserEvents.console.filter((event) => event.type === 'error');
    const silentFailures = [
      ...browserEvents.pageErrors.map((event) => ({
        area: 'browser-page-error',
        reproduction_steps: [`Navigate through selected routes: ${selectedRoutes.join(', ')}`],
        observed: event,
      })),
      ...browserEvents.failedRequests
        .filter((event) => !/favicon\.ico/i.test(event.url))
        .map((event) => ({
          area: 'failed-request',
          reproduction_steps: [`Navigate through selected routes: ${selectedRoutes.join(', ')}`],
          observed: event,
        })),
      ...(malformedRoute.server_error ? [{
        area: 'malformed-route',
        reproduction_steps: [`Open ${malformedRoute.url}`],
        observed: malformedRoute,
      }] : []),
    ];

    metrics = {
      status: 'complete',
      missing_fields: [],
      deliverable_values: {
        console_errors_during_normal_usage: consoleErrors.length,
        server_unhandled_promise_rejections: serverLogScan.unhandled_error_count,
        network_disconnect_recovery_status: networkRecovery.status,
        missing_error_boundaries: errorBoundaries.missing_error_boundaries,
        silent_failures_with_reproduction_steps: silentFailures,
      },
      normal_usage: normalUsage,
      browser_events: browserEvents,
      network_recovery: networkRecovery,
      malformed_route: malformedRoute,
      throttled_navigation: throttledNavigation,
      server_log_scan: serverLogScan,
      error_boundary_scan: errorBoundaries,
    };
  } finally {
    await browser.close();
  }
} catch (error) {
  metrics = {
    status: 'incomplete',
    missing_fields: [`Runtime scan could not run against ${webBaseUrl}: ${describeError(error)}`],
    deliverable_values: {
      console_errors_during_normal_usage: null,
      server_unhandled_promise_rejections: null,
      network_disconnect_recovery_status: 'not_measured',
      missing_error_boundaries: [],
      silent_failures_with_reproduction_steps: [],
    },
  };
}

await writeJson(path.join(runDir, 'runtime-events.json'), metrics.browser_events || {});
await writeJson(path.join(runDir, 'runtime-edge-cases.json'), {
  network_recovery: metrics.network_recovery || null,
  malformed_route: metrics.malformed_route || null,
  throttled_navigation: metrics.throttled_navigation || null,
  server_log_scan: metrics.server_log_scan || null,
  error_boundary_scan: metrics.error_boundary_scan || null,
});

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  selectedRoutes,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    web_base_url: webBaseUrl,
    api_base_url: apiBaseUrl,
  },
});
const requirementReport = {
  suite,
  status: metrics.status,
  categories: [
    categoryRequirementReport('runtime_error_edge_case', metrics.status, metrics.deliverable_values, metrics.missing_fields || []),
  ],
};
const methodology = `# Runtime Edge Case Methodology

Command: \`node audit/scripts/runtime-edge-cases.mjs --phase ${phase}\`

The script logs into the real web app, navigates selected major routes, captures screenshots, records browser console errors, page errors, and failed requests, scans recent API container logs for unhandled error patterns, toggles browser offline/online mode for disconnect recovery, checks a malformed document route, and performs a Slow 3G navigation smoke test.

The scan is non-destructive and records observed failures as baseline evidence rather than suppressing them.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Runtime edge-case audit complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

function attachBrowserEventCapture(page) {
  const events = {
    console: [],
    pageErrors: [],
    failedRequests: [],
  };
  page.on('console', (message) => {
    events.console.push({
      type: message.type(),
      text: message.text().slice(0, 500),
      location: message.location(),
    });
  });
  page.on('pageerror', (error) => {
    events.pageErrors.push({ message: error.message, stack: error.stack?.slice(0, 1000) || null });
  });
  page.on('requestfailed', (request) => {
    events.failedRequests.push({
      url: request.url(),
      method: request.method(),
      failure: request.failure()?.errorText || null,
    });
  });
  return events;
}

async function login(page, apiUrl, webUrl) {
  await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const csrf = await page.request.get(`${apiUrl}/api/csrf-token`);
  const token = (await csrf.json()).token;
  const loginResponse = await page.request.post(`${apiUrl}/api/auth/login`, {
    headers: { 'x-csrf-token': token },
    data: { email: process.env.AUDIT_EMAIL || 'dev@ship.local', password: process.env.AUDIT_PASSWORD || 'admin123' },
  });
  if (!loginResponse.ok()) throw new Error(`Login failed with HTTP ${loginResponse.status()}`);
  const storage = await page.request.storageState();
  await page.context().addCookies(storage.cookies);
}

async function checkNetworkRecovery(page, context, webUrl) {
  const route = '/docs';
  await page.goto(`${webUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await context.setOffline(true);
  let offlineObserved = false;
  try {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 });
  } catch {
    offlineObserved = true;
  }
  await context.setOffline(false);
  try {
    await page.goto(`${webUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return { route, offline_observed: offlineObserved, recovered_after_reconnect: true, status: 'Pass' };
  } catch (error) {
    return { route, offline_observed: offlineObserved, recovered_after_reconnect: false, status: 'Fail', error: describeError(error) };
  }
}

async function checkMalformedRoute(page, webUrl) {
  const url = `${webUrl}/documents/not-a-uuid`;
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const bodyText = await page.locator('body').innerText({ timeout: 5000 }).catch(() => '');
  return {
    url,
    http_status: response?.status() || null,
    body_excerpt: bodyText.slice(0, 300),
    server_error: /internal server error|stack|exception/i.test(bodyText),
  };
}

async function checkThrottledNavigation(page, webUrl) {
  const session = await page.context().newCDPSession(page);
  await session.send('Network.enable');
  await session.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 400,
    downloadThroughput: Math.floor((400 * 1024) / 8),
    uploadThroughput: Math.floor((400 * 1024) / 8),
  });
  const started = performance.now();
  try {
    await page.goto(`${webUrl}/issues`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    return { route: '/issues', status: 'Pass', duration_ms: Math.round(performance.now() - started) };
  } catch (error) {
    return { route: '/issues', status: 'Fail', duration_ms: Math.round(performance.now() - started), error: describeError(error) };
  } finally {
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: -1,
    }).catch(() => {});
  }
}

function scanServerLogs() {
  const command = runCommand('docker', ['compose', '-f', 'docker-compose.local.yml', 'logs', '--tail=500', 'api']);
  const output = `${command.stdout}\n${command.stderr}`;
  const matches = output
    .split(/\r?\n/)
    .filter((line) => /UnhandledPromiseRejection|unhandled promise|uncaught|TypeError|ReferenceError|SyntaxError/i.test(line));
  return {
    command: command.command,
    command_ok: command.ok,
    unhandled_error_count: matches.length,
    matches: matches.slice(-25),
  };
}

async function scanErrorBoundaries() {
  const files = await listFiles(path.join(repoRoot, 'web/src'), ['.ts', '.tsx']);
  const boundaryFiles = [];
  for (const file of files) {
    const text = await readText(file);
    if (/componentDidCatch|getDerivedStateFromError|ErrorBoundary/i.test(text)) {
      boundaryFiles.push(path.relative(repoRoot, file).replaceAll(path.sep, '/'));
    }
  }
  return {
    boundary_files: boundaryFiles,
    missing_error_boundaries: boundaryFiles.length === 0 ? ['No React error boundary implementation found under web/src.'] : [],
  };
}
