import path from 'node:path';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import { buildManifest, buildRunContext, categoryRequirementReport, createRun, describeError, ensureDir, getArg, writeJson, writeStandardRunFiles } from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'accessibility';
const webBaseUrl = getArg('web-url', process.env.AUDIT_WEB_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const apiBaseUrl = getArg('api-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const { runId, runDir, git } = await createRun(phase, suite);
const screenshotDir = path.join(runDir, 'screenshots');
const lighthouseDir = path.join(runDir, 'lighthouse');
await ensureDir(screenshotDir);
await ensureDir(lighthouseDir);

const selectedPages = ['/my-week', '/docs', '/issues', '/projects', '/team/allocation', '/team/status', '/settings'];
let metrics;
let missing = [];
let userDataDir = null;

try {
  const { chromium } = await import('@playwright/test');
  const axe = await import('@axe-core/playwright');
  const lighthouse = (await import('lighthouse')).default;
  const getPort = (await import('get-port')).default;
  const remoteDebuggingPort = await getPort();
  userDataDir = path.join(runDir, 'chrome-profile');
  const chrome = await launchAuditedChrome(chromium.executablePath(), remoteDebuggingPort, userDataDir);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${remoteDebuggingPort}`);
  const results = [];
  try {
    const context = browser.contexts()[0] || await browser.newContext();
    const page = context.pages()[0] || await context.newPage();
    await login(page, apiBaseUrl, webBaseUrl);
    for (const route of selectedPages) {
      const url = `${webBaseUrl}${route}`;
      await page.goto(url, { waitUntil: 'networkidle', timeout: 30_000 });
      const screenshotName = `${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root'}.png`;
      await page.screenshot({ path: path.join(screenshotDir, screenshotName), fullPage: true });
      const analysis = await new axe.AxeBuilder({ page }).analyze();
      const keyboard = await keyboardSmoke(page);
      const accessibilityTree = await accessibilityTreeSmoke(page);
      results.push({
        route,
        url,
        screenshot: `screenshots/${screenshotName}`,
        keyboard,
        accessibility_tree: accessibilityTree,
        violations: analysis.violations.map((violation) => ({
          id: violation.id,
          impact: violation.impact,
          description: violation.description,
          nodes: violation.nodes.map((node) => ({ target: node.target, failureSummary: node.failureSummary })),
        })),
      });
    }
  } finally {
    await browser.close();
    await stopChrome(chrome);
  }
  await attachLighthouseScores({ chromium, lighthouse, getPort, userDataDir, results });
  metrics = summarize(results);
} catch (error) {
  missing.push(`Accessibility scan could not run against ${webBaseUrl}: ${describeError(error)}`);
  metrics = {
    status: 'incomplete',
    missing_fields: missing,
    deliverable_values: {
      lighthouse_accessibility_score_per_page: {},
      total_critical_and_serious_violations: null,
      keyboard_navigation_completeness: 'not_measured',
      color_contrast_failure_count: null,
      missing_aria_labels_or_roles_with_locations: [],
    },
  };
} finally {
  if (userDataDir) {
    await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

await writeJson(path.join(runDir, 'axe-results.json'), metrics.raw_results || []);
await writeJson(path.join(runDir, 'accessibility-smoke.json'), metrics.accessibility_smoke || []);
await writeJson(path.join(runDir, 'lighthouse-summary.json'), metrics.lighthouse_summary || {});

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  selectedRoutes: selectedPages,
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    web_base_url: webBaseUrl,
    api_base_url: apiBaseUrl,
  },
});
const requirementReport = {
  suite,
  status: missing.length === 0 && metrics.status === 'complete' ? 'complete' : 'incomplete',
  categories: [
    categoryRequirementReport('accessibility_compliance', missing.length === 0 && metrics.status === 'complete' ? 'complete' : 'incomplete', metrics.deliverable_values, [...(metrics.missing_fields || []), ...missing]),
  ],
};
const methodology = `# Accessibility Scan Methodology

Command: \`node audit/scripts/accessibility-scan.mjs --phase ${phase}\`

The script opens the real web app with Playwright, logs in with local credentials, visits selected major routes, captures PNG screenshots, runs axe on each page, runs Lighthouse accessibility audits through the same logged-in Chrome profile, and performs keyboard/accessibility-tree smoke checks.

The accessibility-tree smoke check is automated evidence that major page landmarks and names are exposed to assistive technology. A human screen-reader pass remains a final-submission manual evidence gate.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Accessibility scan complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

async function login(page, apiUrl, webUrl) {
  await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const csrf = await page.request.get(`${apiUrl}/api/csrf-token`);
  const token = (await csrf.json()).token;
  const login = await page.request.post(`${apiUrl}/api/auth/login`, {
    headers: { 'x-csrf-token': token },
    data: { email: process.env.AUDIT_EMAIL || 'dev@ship.local', password: process.env.AUDIT_PASSWORD || 'admin123' },
  });
  if (!login.ok()) throw new Error(`Login failed with HTTP ${login.status()}`);
  const cookies = await page.request.storageState();
  await page.context().addCookies(cookies.cookies);
}

async function launchAuditedChrome(executablePath, port, userDataDir) {
  await ensureDir(userDataDir);
  const chrome = spawn(executablePath, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
  ], {
    stdio: 'ignore',
  });

  await waitForCdp(port);
  return chrome;
}

async function attachLighthouseScores({ chromium, lighthouse, getPort, userDataDir, results }) {
  const port = await getPort();
  const chrome = await launchAuditedChrome(chromium.executablePath(), port, userDataDir);
  try {
    for (const result of results) {
      const lighthouseResult = await lighthouse(result.url, {
        port,
        output: 'json',
        logLevel: 'error',
        onlyCategories: ['accessibility'],
      });
      const lighthouseName = `${result.route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root'}.json`;
      await fsp.writeFile(
        path.join(lighthouseDir, lighthouseName),
        lighthouseResult.report,
        'utf8'
      );
      result.lighthouse_report = `lighthouse/${lighthouseName}`;
      result.lighthouse_accessibility_score = lighthouseResult.lhr.categories.accessibility.score === null
        ? null
        : Math.round(lighthouseResult.lhr.categories.accessibility.score * 100);
    }
  } finally {
    await stopChrome(chrome);
  }
}

async function stopChrome(chrome) {
  if (!chrome || chrome.killed) return;
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 2000);
    chrome.once('exit', () => {
      clearTimeout(timeout);
      resolve();
    });
    chrome.kill();
  });
}

async function waitForCdp(port) {
  const deadline = Date.now() + 30_000;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for Chrome CDP on port ${port}: ${describeError(lastError)}`);
}

async function keyboardSmoke(page) {
  await page.keyboard.press('Home').catch(() => {});
  const seen = [];
  for (let i = 0; i < 25; i += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body) return null;
      return {
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute('role'),
        ariaLabel: element.getAttribute('aria-label'),
        text: (element.textContent || '').trim().slice(0, 80),
      };
    });
    if (focused) seen.push(focused);
  }
  const unique = new Set(seen.map((item) => JSON.stringify(item))).size;
  return {
    focusable_elements_sampled: seen.length,
    unique_focus_targets: unique,
    completeness: unique >= 8 ? 'Full' : unique >= 3 ? 'Partial' : 'Broken',
    sample: seen.slice(0, 10),
  };
}

async function accessibilityTreeSmoke(page) {
  try {
    const session = await page.context().newCDPSession(page);
    await session.send('Accessibility.enable');
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const summary = summarizeAccessibilityNodes(nodes || []);
    return {
      available: Array.isArray(nodes),
      named_nodes: summary.namedNodes,
      landmark_or_heading_nodes: summary.landmarkOrHeadingNodes,
      status: summary.namedNodes >= 10 && summary.landmarkOrHeadingNodes >= 1 ? 'Pass' : 'Partial',
    };
  } catch (error) {
    return {
      available: false,
      status: 'NotAvailable',
      error: describeError(error),
    };
  }
}

function summarizeAccessibilityNodes(nodes) {
  return nodes.reduce((summary, node) => {
    const name = node.name?.value;
    const role = node.role?.value;
    return {
      namedNodes: summary.namedNodes + (typeof name === 'string' && name.trim() ? 1 : 0),
      landmarkOrHeadingNodes: summary.landmarkOrHeadingNodes + (/heading|banner|navigation|main|contentinfo|region|table|row|button|link/i.test(role || '') ? 1 : 0),
    };
  }, { namedNodes: 0, landmarkOrHeadingNodes: 0 });
}

function summarize(results) {
  const criticalSerious = results.flatMap((result) => result.violations).filter((violation) => violation.impact === 'critical' || violation.impact === 'serious');
  const contrastFailures = results.flatMap((result) => result.violations).filter((violation) => violation.id === 'color-contrast').length;
  const aria = results.flatMap((result) => result.violations.map((violation) => ({ route: result.route, ...violation })))
    .filter((violation) => /aria|label|role/i.test(`${violation.id} ${violation.description}`))
    .map((violation) => ({ route: violation.route, id: violation.id, impact: violation.impact, targets: violation.nodes.flatMap((node) => node.target) }));
  const keyboardCompleteness = summarizeKeyboard(results);
  return {
    status: 'complete',
    missing_fields: [],
    deliverable_values: {
      lighthouse_accessibility_score_per_page: Object.fromEntries(results.map((result) => [result.route, result.lighthouse_accessibility_score])),
      total_critical_and_serious_violations: criticalSerious.length,
      keyboard_navigation_completeness: keyboardCompleteness,
      color_contrast_failure_count: contrastFailures,
      missing_aria_labels_or_roles_with_locations: aria,
    },
    lighthouse_summary: Object.fromEntries(results.map((result) => [result.route, {
      score: result.lighthouse_accessibility_score,
      report: result.lighthouse_report,
    }])),
    accessibility_smoke: results.map((result) => ({
      route: result.route,
      keyboard: result.keyboard,
      accessibility_tree: result.accessibility_tree,
    })),
    raw_results: results,
  };
}

function summarizeKeyboard(results) {
  const values = results.map((result) => result.keyboard.completeness);
  if (values.every((value) => value === 'Full')) return 'Full';
  if (values.every((value) => value === 'Broken')) return 'Broken';
  return 'Partial';
}
