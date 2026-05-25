import path from 'node:path';
import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import {
  buildManifest,
  buildRunContext,
  categoryRequirementReport,
  contractPath,
  createRun,
  describeError,
  ensureDir,
  getArg,
  hashString,
  pathExists,
  readText,
  writeJson,
  writeStandardRunFiles,
} from './lib/common.mjs';

const phase = getArg('phase', 'baseline');
const suite = 'accessibility';
const webBaseUrl = getArg('web-url', process.env.AUDIT_WEB_BASE_URL || 'http://localhost:5173').replace(/\/$/, '');
const apiBaseUrl = getArg('api-url', process.env.AUDIT_API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const auditSettings = {
  wcag_target: 'WCAG 2.1 Level AA',
  section_508_reference: 'Revised Section 508 references WCAG 2.0 Level AA; WCAG 2.1 AA is the project target.',
  axe_tags: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'],
  viewport: parseViewport(getArg('viewport', process.env.AUDIT_A11Y_VIEWPORT || '1366x900')),
  color_scheme: getArg('color-scheme', process.env.AUDIT_A11Y_COLOR_SCHEME || 'light'),
  reduced_motion: getArg('reduced-motion', process.env.AUDIT_A11Y_REDUCED_MOTION || 'reduce'),
  max_tab_stops: parsePositiveInteger(getArg('max-tab-stops', process.env.AUDIT_A11Y_MAX_TAB_STOPS || '200'), 200),
  lighthouse_form_factor: 'desktop',
  lighthouse_categories: ['accessibility'],
};
const { runId, runDir, git } = await createRun(phase, suite);
const screenshotDir = path.join(runDir, 'screenshots');
const lighthouseDir = path.join(runDir, 'lighthouse');
await ensureDir(screenshotDir);
await ensureDir(lighthouseDir);

const selectedPageTemplates = await loadAccessibilityPageTemplates();
let metrics;
let missing = [];
let userDataDir = null;
let sample = emptySample(selectedPageTemplates);
const screenReaderEvidence = await collectScreenReaderEvidence(runDir);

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
    await page.setViewportSize(auditSettings.viewport);
    await page.emulateMedia({
      colorScheme: auditSettings.color_scheme === 'dark' ? 'dark' : 'light',
      reducedMotion: auditSettings.reduced_motion === 'no-preference' ? 'no-preference' : 'reduce',
    });
    await login(page, apiBaseUrl, webBaseUrl);
    sample = await buildAccessibilitySample(page, apiBaseUrl, selectedPageTemplates);
    missing.push(...sample.missing_fields);
    for (const pageSpec of sample.pages) {
      const { route, route_template } = pageSpec;
      const url = `${webBaseUrl}${route}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const screenshotName = `${route.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'root'}.png`;
      await page.screenshot({ path: path.join(screenshotDir, screenshotName), fullPage: true });
      const analysis = await new axe.AxeBuilder({ page })
        .withTags(auditSettings.axe_tags)
        .analyze();
      const keyboard = await keyboardSmoke(page, auditSettings.max_tab_stops);
      const accessibilityTree = await accessibilityTreeSmoke(page);
      results.push({
        route,
        route_template,
        url,
        screenshot: `screenshots/${screenshotName}`,
        keyboard,
        accessibility_tree: accessibilityTree,
        violations: analysis.violations.map((violation) => ({
          id: violation.id,
          impact: violation.impact,
          tags: violation.tags,
          description: violation.description,
          node_count: violation.nodes.length,
          nodes: violation.nodes.map((node) => ({ target: node.target, failureSummary: node.failureSummary })),
        })),
      });
    }
  } finally {
    await browser.close();
    await stopChrome(chrome);
  }
  await attachLighthouseScores({ chromium, lighthouse, getPort, userDataDir, results });
  metrics = summarize(results, sample, screenReaderEvidence);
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
      screen_reader_manual_test_status: screenReaderEvidence.status,
      conformance_claim_status: 'not_assessed',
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
await fsp.writeFile(path.join(runDir, 'screen-reader-checklist.md'), renderScreenReaderChecklist(screenReaderEvidence), 'utf8');

const manifest = await buildManifest({ phase, suite, runId, git });
const runContext = await buildRunContext({
  selectedRoutes: sample.pages.map((page) => page.route),
  includeEnvironment: true,
  includeFeatureFlags: true,
  extra: {
    web_base_url: webBaseUrl,
    api_base_url: apiBaseUrl,
    selected_route_templates: selectedPageTemplates,
    resolved_route_parameters: sample.resolved_parameters,
    resolved_route_parameter_semantics: sample.resolved_parameter_semantics,
    accessibility_sample_hash: sample.sample_hash,
    accessibility_raw_sample_hash: sample.raw_sample_hash,
    accessibility_sample_document_counts: sample.document_counts_by_type,
    accessibility_run_settings: auditSettings,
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

The selected routes come from \`audit/audit-contract.yml#accessibility_pages\`. Dynamic templates such as \`/documents/{wikiDocId}\` are resolved against the authenticated API response so baseline and after runs can compare the same real content sample.

Lighthouse remains the PRD headline KPI, but it is treated as an automated proxy score. Axe totals count affected DOM node instances by impact so repeated issues are visible. Keyboard completeness is based on the share of visible focusable elements reached by Tab within the configured tab budget, not just a fixed smoke sample.

Color contrast follows WCAG 2.1 AA thresholds: normal text 4.5:1, large text 3:1, and non-text UI/focus indicators 3:1 where applicable. Automated contrast output comes from axe and must be backed by manual review for visual states that automation cannot infer.

The accessibility-tree smoke check is automated evidence that major page landmarks and names are exposed to assistive technology. It is not a substitute for a real screen-reader pass. The generated \`screen-reader-checklist.md\` records the required manual tasks and whether external evidence was attached with \`--screen-reader-evidence <path>\` or \`AUDIT_SCREEN_READER_EVIDENCE\`.
`;

await writeStandardRunFiles({ runDir, manifest, runContext, metrics, requirementReport, methodology });
console.log(`Accessibility scan complete. Artifacts: ${path.relative(process.cwd(), runDir)}`);

function parseViewport(value) {
  const match = String(value || '').match(/^(\d+)x(\d+)$/i);
  if (!match) return { width: 1366, height: 900 };
  return {
    width: Number.parseInt(match[1], 10),
    height: Number.parseInt(match[2], 10),
  };
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function loadAccessibilityPageTemplates() {
  const fallback = ['/my-week', '/docs', '/documents/{wikiDocId}', '/issues', '/projects', '/team/allocation', '/team/status', '/settings'];
  try {
    const contract = await readText(contractPath);
    const match = contract.match(/^accessibility_pages:\s*\r?\n((?:\s+-\s+.+\r?\n?)+)/m);
    if (!match) return fallback;
    const pages = match[1]
      .split(/\r?\n/)
      .map((line) => line.match(/^\s+-\s+(.+?)\s*$/)?.[1])
      .filter(Boolean);
    return pages.length > 0 ? pages : fallback;
  } catch {
    return fallback;
  }
}

function emptySample(routeTemplates) {
  return {
    route_templates: routeTemplates,
    pages: [],
    resolved_parameters: {},
    resolved_parameter_semantics: {},
    document_counts_by_type: {},
    sample_hash: hashString(JSON.stringify({ routeTemplates, pages: [] })),
    raw_sample_hash: hashString(JSON.stringify({ routeTemplates, pages: [] })),
    missing_fields: [],
  };
}

async function buildAccessibilitySample(page, apiUrl, routeTemplates) {
  const missingFields = [];
  const documents = await fetchDocuments(page, apiUrl, missingFields);
  const documentCountsByType = countDocumentsByType(documents);
  const resolvedParameters = selectResolvedParameters(documents);
  const resolvedParameterSemantics = semanticResolvedParameters(resolvedParameters);
  const pages = [];

  for (const routeTemplate of routeTemplates) {
    const route = resolveRouteTemplate(routeTemplate, resolvedParameters);
    if (!route) {
      missingFields.push(`Accessibility route template could not be resolved: ${routeTemplate}`);
      continue;
    }
    pages.push({ route_template: routeTemplate, route });
  }

  const sampleHashInput = {
    route_templates: routeTemplates,
    resolved_parameters: resolvedParameterSemantics,
    document_counts_by_type: documentCountsByType,
  };
  const rawSampleHashInput = {
    route_templates: routeTemplates,
    pages,
    resolved_parameters: resolvedParameters,
    document_counts_by_type: documentCountsByType,
  };

  return {
    route_templates: routeTemplates,
    pages,
    resolved_parameters: resolvedParameters,
    resolved_parameter_semantics: resolvedParameterSemantics,
    document_counts_by_type: documentCountsByType,
    sample_hash: hashString(JSON.stringify(sampleHashInput)),
    raw_sample_hash: hashString(JSON.stringify(rawSampleHashInput)),
    missing_fields: missingFields,
  };
}

async function fetchDocuments(page, apiUrl, missingFields) {
  try {
    const response = await page.request.get(`${apiUrl}/api/documents`);
    if (!response.ok()) {
      missingFields.push(`Could not fetch documents for accessibility route resolution: HTTP ${response.status()}`);
      return [];
    }
    const documents = await response.json();
    return Array.isArray(documents) ? documents : [];
  } catch (error) {
    missingFields.push(`Could not fetch documents for accessibility route resolution: ${describeError(error)}`);
    return [];
  }
}

function countDocumentsByType(documents) {
  return documents.reduce((counts, document) => {
    const type = document?.document_type || 'unknown';
    counts[type] = (counts[type] || 0) + 1;
    return counts;
  }, {});
}

function selectResolvedParameters(documents) {
  const byType = new Map();
  for (const document of [...documents].sort(compareDocumentsForAuditSample)) {
    const type = document?.document_type;
    if (!type || byType.has(type)) continue;
    byType.set(type, {
      id: document.id,
      title: document.title || null,
      document_type: type,
    });
  }

  return {
    wikiDocId: byType.get('wiki') || null,
    issueDocId: byType.get('issue') || null,
    projectDocId: byType.get('project') || null,
    programDocId: byType.get('program') || null,
    sprintDocId: byType.get('sprint') || null,
  };
}

function semanticResolvedParameters(resolvedParameters) {
  return Object.fromEntries(
    Object.entries(resolvedParameters).map(([name, document]) => [
      name,
      document
        ? {
            title: document.title || null,
            document_type: document.document_type || null,
          }
        : null,
    ])
  );
}

function compareDocumentsForAuditSample(left, right) {
  const leftPosition = Number.isFinite(left?.position) ? left.position : Number.MAX_SAFE_INTEGER;
  const rightPosition = Number.isFinite(right?.position) ? right.position : Number.MAX_SAFE_INTEGER;
  if (leftPosition !== rightPosition) return leftPosition - rightPosition;
  const leftTitle = String(left?.title || '');
  const rightTitle = String(right?.title || '');
  const titleCompare = leftTitle.localeCompare(rightTitle);
  if (titleCompare !== 0) return titleCompare;
  return String(left?.id || '').localeCompare(String(right?.id || ''));
}

function resolveRouteTemplate(routeTemplate, resolvedParameters) {
  let unresolved = false;
  const route = routeTemplate.replace(/\{([^}]+)\}/g, (_match, name) => {
    const value = resolvedParameters[name]?.id;
    if (!value) {
      unresolved = true;
      return '';
    }
    return value;
  });
  return unresolved || route.includes('//') || /\/$/.test(route) ? null : route;
}

async function collectScreenReaderEvidence(currentRunDir) {
  const evidenceArg = getArg('screen-reader-evidence', process.env.AUDIT_SCREEN_READER_EVIDENCE || '');
  if (!evidenceArg) {
    return {
      status: 'manual_evidence_not_provided',
      artifact: null,
      note: 'Automated accessibility-tree smoke checks ran, but real screen-reader evidence must be supplied separately for a conformance claim.',
    };
  }

  const sourcePath = path.resolve(process.cwd(), evidenceArg);
  if (!(await pathExists(sourcePath))) {
    return {
      status: 'manual_evidence_missing',
      artifact: null,
      note: `Configured screen-reader evidence file was not found: ${sourcePath}`,
    };
  }

  const targetName = `screen-reader-evidence${path.extname(sourcePath) || '.md'}`;
  const targetPath = path.join(currentRunDir, targetName);
  await fsp.copyFile(sourcePath, targetPath);
  return {
    status: 'manual_evidence_provided',
    artifact: targetName,
    note: `Attached manual screen-reader evidence from ${path.basename(sourcePath)}.`,
  };
}

function renderScreenReaderChecklist(evidence) {
  return `# Screen Reader Manual Evidence Checklist

Status: ${evidence.status}

${evidence.note}

Manual pass required before making a WCAG/508 conformance claim:

- NVDA with Firefox or Chrome, or VoiceOver with Safari, can identify page title, landmarks, headings, and current navigation state.
- Login, document list, document detail/editor, issues list, team allocation, team status, and settings routes can be understood without sighted context.
- Dynamic changes such as loading, save status, validation errors, dialogs, command palette, and destructive confirmations are announced.
- Focus order matches visual/task order and focus is returned after dialogs, menus, and transient panels close.
- Keyboard-only operation covers Tab, Shift+Tab, Enter, Space, Escape, and arrow-key behavior where widgets require arrow navigation.
- User-generated document content, issue status, priority, ownership, and relationships expose names/roles/values that are meaningful out of context.
`;
}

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
      const lighthouseResult = await lighthouse(
        result.url,
        {
          port,
          output: 'json',
          logLevel: 'error',
        },
        {
          extends: 'lighthouse:default',
          settings: {
            onlyCategories: auditSettings.lighthouse_categories,
            formFactor: auditSettings.lighthouse_form_factor,
            screenEmulation: {
              mobile: false,
              width: auditSettings.viewport.width,
              height: auditSettings.viewport.height,
              deviceScaleFactor: 1,
              disabled: false,
            },
          },
        }
      );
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

async function keyboardSmoke(page, maxTabStops) {
  await page.keyboard.press('Escape').catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  const focusable = await page.evaluate(listVisibleFocusableElements);
  await page.evaluate(installKeyboardAuditSentinel);

  const seen = [];
  let wrappedToSentinel = false;
  let repeatedFocusStreak = 0;
  let previousSelector = null;
  const tabBudget = Math.min(
    Number.isFinite(maxTabStops) && maxTabStops > 0 ? maxTabStops : 200,
    Math.max(focusable.length + 5, 25)
  );

  try {
    for (let i = 0; i < tabBudget; i += 1) {
      await page.keyboard.press('Tab');
      const focused = await page.evaluate(describeActiveElementForKeyboardAudit);
      if (!focused) continue;
      if (focused.auditSentinel) {
        wrappedToSentinel = seen.length > 0;
        if (wrappedToSentinel) break;
        continue;
      }
      seen.push(focused);

      if (focused.selector === previousSelector) {
        repeatedFocusStreak += 1;
      } else {
        repeatedFocusStreak = 0;
        previousSelector = focused.selector;
      }

      const uniqueSeen = new Set(seen.map((item) => item.selector));
      if (uniqueSeen.size >= focusable.length) break;
      if (repeatedFocusStreak >= 5) break;
    }
  } finally {
    await page.evaluate(removeKeyboardAuditSentinel).catch(() => {});
  }

  const reachableSelectors = new Set(seen.map((item) => item.selector));
  const uniqueReachable = Array.from(new Map(seen.map((item) => [item.selector, item])).values());
  const unreachable = focusable.filter((item) => !reachableSelectors.has(item.selector));
  const reachabilityRatio = focusable.length === 0 ? 1 : uniqueReachable.length / focusable.length;
  const potentialTrap = !wrappedToSentinel && unreachable.length > 0 && seen.length >= tabBudget;

  return {
    visible_focusable_elements: focusable.length,
    reachable_focus_targets: uniqueReachable.length,
    unreachable_focus_targets: unreachable.length,
    reachability_ratio: Math.round(reachabilityRatio * 1000) / 1000,
    tab_budget: tabBudget,
    wrapped_to_start: wrappedToSentinel,
    potential_keyboard_trap: potentialTrap,
    completeness: keyboardCompletenessForRoute(reachabilityRatio, potentialTrap, focusable.length),
    unreachable_sample: unreachable.slice(0, 10),
    sample: uniqueReachable.slice(0, 10),
  };
}

function listVisibleFocusableElements() {
  const selector = [
    'a[href]',
    'button',
    'input',
    'select',
    'textarea',
    '[tabindex]',
    '[contenteditable="true"]',
    '[role="button"]',
    '[role="link"]',
    '[role="menuitem"]',
    '[role="option"]',
    '[role="tab"]',
    '[role="treeitem"]',
  ].join(',');

  function isHiddenByAncestor(element) {
    return Boolean(element.closest('[hidden], [inert], [aria-hidden="true"]'));
  }

  function isFocusable(element) {
    if (element.dataset.auditFocusSentinel === 'true') return false;
    if (element.hasAttribute('disabled')) return false;
    if (element.getAttribute('aria-disabled') === 'true') return false;
    if (element.getAttribute('tabindex') === '-1') return false;
    if (isHiddenByAncestor(element)) return false;
    const style = window.getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return false;
    return true;
  }

  function describe(element) {
    const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);
    return {
      selector: stableSelector(element),
      tag: element.tagName.toLowerCase(),
      role: element.getAttribute('role'),
      name: element.getAttribute('aria-label') || element.getAttribute('title') || text || null,
      text,
    };
  }

  function stableSelector(element) {
    const cssEscape = window.CSS?.escape || ((value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
    if (element.id) return `#${cssEscape(element.id)}`;
    const testId = element.getAttribute('data-testid') || element.getAttribute('data-test');
    if (testId) return `[data-testid="${cssEscape(testId)}"]`;

    const parts = [];
    let current = element;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.body && parts.length < 5) {
      const tag = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (!parent) break;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      const index = siblings.indexOf(current) + 1;
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag);
      current = parent;
    }
    return parts.length > 0 ? parts.join(' > ') : element.tagName.toLowerCase();
  }

  return Array.from(document.querySelectorAll(selector))
    .filter(isFocusable)
    .map(describe);
}

function installKeyboardAuditSentinel() {
  document.querySelectorAll('[data-audit-focus-sentinel="true"]').forEach((element) => element.remove());
  const sentinel = document.createElement('button');
  sentinel.type = 'button';
  sentinel.dataset.auditFocusSentinel = 'true';
  sentinel.setAttribute('aria-hidden', 'true');
  sentinel.textContent = 'audit focus sentinel';
  Object.assign(sentinel.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: '1px',
    height: '1px',
    opacity: '0',
    pointerEvents: 'none',
    zIndex: '-1',
  });
  document.body.prepend(sentinel);
  sentinel.focus();
}

function removeKeyboardAuditSentinel() {
  document.querySelectorAll('[data-audit-focus-sentinel="true"]').forEach((element) => element.remove());
}

function describeActiveElementForKeyboardAudit() {
  const element = document.activeElement;
  if (!element || element === document.body) return null;
  if (element.dataset?.auditFocusSentinel === 'true') {
    return { auditSentinel: true, selector: '[data-audit-focus-sentinel="true"]' };
  }

  const cssEscape = window.CSS?.escape || ((value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&'));
  const text = (element.innerText || element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 80);

  function stableSelector(target) {
    if (target.id) return `#${cssEscape(target.id)}`;
    const testId = target.getAttribute('data-testid') || target.getAttribute('data-test');
    if (testId) return `[data-testid="${cssEscape(testId)}"]`;

    const parts = [];
    let current = target;
    while (current && current.nodeType === Node.ELEMENT_NODE && current !== document.body && parts.length < 5) {
      const tag = current.tagName.toLowerCase();
      const parent = current.parentElement;
      if (!parent) break;
      const siblings = Array.from(parent.children).filter((child) => child.tagName === current.tagName);
      const index = siblings.indexOf(current) + 1;
      parts.unshift(siblings.length > 1 ? `${tag}:nth-of-type(${index})` : tag);
      current = parent;
    }
    return parts.length > 0 ? parts.join(' > ') : target.tagName.toLowerCase();
  }

  return {
    auditSentinel: false,
    selector: stableSelector(element),
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute('role'),
    name: element.getAttribute('aria-label') || element.getAttribute('title') || text || null,
    text,
  };
}

function keyboardCompletenessForRoute(reachabilityRatio, potentialTrap, focusableCount) {
  if (focusableCount === 0) return 'Full';
  if (!potentialTrap && reachabilityRatio >= 1) return 'Full';
  if (!potentialTrap && reachabilityRatio >= 0.9) return 'Partial';
  if (reachabilityRatio >= 0.5) return 'Partial';
  return 'Broken';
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

function summarize(results, currentSample, currentScreenReaderEvidence) {
  const violations = results.flatMap((result) => result.violations.map((violation) => ({ route: result.route, ...violation })));
  const criticalSerious = violations.filter((violation) => violation.impact === 'critical' || violation.impact === 'serious');
  const criticalSeriousNodeCount = criticalSerious.reduce((total, violation) => total + violation.node_count, 0);
  const contrastFailures = violations.filter((violation) => /(^|-)contrast($|-)/i.test(violation.id));
  const contrastFailureNodeCount = contrastFailures.reduce((total, violation) => total + violation.node_count, 0);
  const aria = results.flatMap((result) => result.violations.map((violation) => ({ route: result.route, ...violation })))
    .filter((violation) => /aria|label|role/i.test(`${violation.id} ${violation.description}`))
    .map((violation) => ({ route: violation.route, id: violation.id, impact: violation.impact, node_count: violation.node_count, targets: violation.nodes.flatMap((node) => node.target) }));
  const keyboardCompleteness = summarizeKeyboard(results);
  const keyboardReachability = Object.fromEntries(results.map((result) => [result.route, {
    visible_focusable_elements: result.keyboard.visible_focusable_elements,
    reachable_focus_targets: result.keyboard.reachable_focus_targets,
    unreachable_focus_targets: result.keyboard.unreachable_focus_targets,
    reachability_ratio: result.keyboard.reachability_ratio,
    potential_keyboard_trap: result.keyboard.potential_keyboard_trap,
    completeness: result.keyboard.completeness,
  }]));
  return {
    status: 'complete',
    missing_fields: [],
    deliverable_values: {
      lighthouse_accessibility_score_per_page: Object.fromEntries(results.map((result) => [result.route, result.lighthouse_accessibility_score])),
      total_critical_and_serious_violations: criticalSeriousNodeCount,
      total_critical_and_serious_rule_count: criticalSerious.length,
      keyboard_navigation_completeness: keyboardCompleteness,
      keyboard_reachability_by_route: keyboardReachability,
      color_contrast_failure_count: contrastFailureNodeCount,
      missing_aria_labels_or_roles_with_locations: aria,
      axe_violations_by_impact: summarizeAxeByImpact(violations),
      accessibility_sample: {
        sample_hash: currentSample.sample_hash,
        raw_sample_hash: currentSample.raw_sample_hash,
        route_templates: currentSample.route_templates,
        resolved_routes: currentSample.pages,
        resolved_parameter_semantics: currentSample.resolved_parameter_semantics,
        document_counts_by_type: currentSample.document_counts_by_type,
      },
      screen_reader_manual_test_status: currentScreenReaderEvidence.status,
      conformance_claim_status: 'not_claimed_automated_metrics_only',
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
    screen_reader_evidence: currentScreenReaderEvidence,
    raw_results: results,
  };
}

function summarizeKeyboard(results) {
  const values = results.map((result) => result.keyboard.completeness);
  if (values.length === 0) return 'Broken';
  if (values.every((value) => value === 'Full')) return 'Full';
  if (values.every((value) => value === 'Broken')) return 'Broken';
  return 'Partial';
}

function summarizeAxeByImpact(violations) {
  const summary = {};
  for (const violation of violations) {
    const impact = violation.impact || 'unknown';
    if (!summary[impact]) summary[impact] = { rule_count: 0, node_count: 0 };
    summary[impact].rule_count += 1;
    summary[impact].node_count += violation.node_count;
  }
  return summary;
}
