# Category 7 Accessibility Improvement

Date: 2026-05-24
Branch: codex/audit-category-7-accessibility
Base SHA: 11c473103ea00bdee3d2e687a55bb62c3edd059a

## Measurement Setup

The before and after accessibility scans used the same local app stack:

- Web URL: `http://localhost:5173`
- API URL: `http://localhost:3000`
- Dedicated local Postgres database: `ship_audit_category_7`
- Audit sample hash: `b72c983ee757689a8c9c2e66c1a97fa1c18288b708c6e609c55300f61e0ce5c8`
- Viewport: `1366x900`
- Color scheme: `light`
- Reduced motion: `reduce`
- Axe tags: `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`

Scan command:

```powershell
node audit/scripts/accessibility-scan.mjs --phase category7-before --web-url http://localhost:5173 --api-url http://localhost:3000
node audit/scripts/accessibility-scan.mjs --phase category7-after --web-url http://localhost:5173 --api-url http://localhost:3000
```

## Evidence Artifacts

Before:

- `audit/artifacts/category7-before/accessibility-2026-05-24T20-42-01-574Z-11c47310/metrics.json`
- `audit/artifacts/category7-before/accessibility-2026-05-24T20-42-01-574Z-11c47310/axe-results.json`
- `audit/artifacts/category7-before/accessibility-2026-05-24T20-42-01-574Z-11c47310/lighthouse-summary.json`
- `audit/artifacts/category7-before/accessibility-2026-05-24T20-42-01-574Z-11c47310/screenshots/`

After:

- `audit/artifacts/category7-after/accessibility-2026-05-24T20-48-16-830Z-11c47310/metrics.json`
- `audit/artifacts/category7-after/accessibility-2026-05-24T20-48-16-830Z-11c47310/axe-results.json`
- `audit/artifacts/category7-after/accessibility-2026-05-24T20-48-16-830Z-11c47310/lighthouse-summary.json`
- `audit/artifacts/category7-after/accessibility-2026-05-24T20-48-16-830Z-11c47310/screenshots/`

## Results

| Metric | Before | After |
| --- | ---: | ---: |
| Lighthouse accessibility score, lowest page | 98 | 98 |
| Critical axe nodes | 2 | 0 |
| Serious axe nodes | 26 | 0 |
| Critical + Serious axe nodes | 28 | 0 |
| Critical + Serious axe rules | 8 | 0 |
| Color contrast failure nodes | 24 | 0 |

All eight audited routes had zero axe violations after the change: `/my-week`, `/docs`, `/documents/{wikiDocId}`, `/issues`, `/projects`, `/team/allocation`, `/team/status`, and `/settings`.

## Reasoning

1. Document tree overflow rows

   The workspace/private document trees used `role="tree"`, but the overflow rows such as `488 more...` were plain list items. Axe flagged this as `aria-required-children` because a tree must expose tree items or groups, not implicit `listitem` children. The fix gives those rows `role="treeitem"` and applies the same role to the empty placeholder state. This preserves the existing link behavior while exposing valid tree semantics. Tradeoff: this does not redesign the broader tree keyboard model; it only fixes the invalid children that caused the critical violations.

2. Low-contrast status badges and counters

   Several compact labels used `text-accent` on `bg-accent/20` or `text-muted/50` on the dark app background. Those combinations were visually subtle but failed automated WCAG contrast checks. The fix changes the high-risk badges to `bg-accent text-white`, inactive count pills to `bg-border text-foreground`, and low-opacity item indices to full `text-muted`. Tradeoff: the badges are slightly stronger visually, but the state remains clear and now has measurable contrast.

3. Current week/day labels

   Current week/day labels in My Week, Team Allocation, and Status Overview used accent-colored text on dark or lightly accented backgrounds. Axe flagged these as serious contrast failures. The fix uses `text-foreground` for the label text and keeps the surrounding ring/background treatment as the current-state indicator. Tradeoff: the text itself is less color-coded, but the current state remains visible through the existing structural highlight.

## Verification

- `pnpm --filter @ship/web type-check`: passed.
- `pnpm --filter @ship/web build`: passed; Vite emitted existing chunk-size/dynamic-import warnings.
- `pnpm --filter @ship/web test`: failed in unrelated, untouched test areas: `src/lib/document-tabs.test.ts`, `src/components/editor/DetailsExtension.test.ts`, and one assertion in `src/hooks/useSessionTimeout.test.ts`.
- Browser sanity check: logged into the local app and verified the document tree exposes the overflow row as a `treeitem`.
