# Accessibility Scan Methodology

Command: `node audit/scripts/accessibility-scan.mjs --phase category7-before`

The script opens the real web app with Playwright, logs in with local credentials, visits selected major routes, captures PNG screenshots, runs axe on each page, runs Lighthouse accessibility audits through the same logged-in Chrome profile, and performs keyboard/accessibility-tree smoke checks.

The selected routes come from `audit/audit-contract.yml#accessibility_pages`. Dynamic templates such as `/documents/{wikiDocId}` are resolved against the authenticated API response so baseline and after runs can compare the same real content sample.

Lighthouse remains the PRD headline KPI, but it is treated as an automated proxy score. Axe totals count affected DOM node instances by impact so repeated issues are visible. Keyboard completeness is based on the share of visible focusable elements reached by Tab within the configured tab budget, not just a fixed smoke sample.

Color contrast follows WCAG 2.1 AA thresholds: normal text 4.5:1, large text 3:1, and non-text UI/focus indicators 3:1 where applicable. Automated contrast output comes from axe and must be backed by manual review for visual states that automation cannot infer.

The accessibility-tree smoke check is automated evidence that major page landmarks and names are exposed to assistive technology. It is not a substitute for a real screen-reader pass. The generated `screen-reader-checklist.md` records the required manual tasks and whether external evidence was attached with `--screen-reader-evidence <path>` or `AUDIT_SCREEN_READER_EVIDENCE`.
