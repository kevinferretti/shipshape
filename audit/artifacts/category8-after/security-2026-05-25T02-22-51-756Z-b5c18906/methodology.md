# Security Probe Methodology

Command: `node audit/scripts/security-probe.mjs --phase category8-after --base-url http://127.0.0.1:3000`

The probe actively tests a live local API for unauthenticated protected route access, weak session token shape, session expiry exposure, login failure handling, CSRF enforcement, member-role privilege escalation, basic injection payload handling, stored/reflected XSS-shaped vectors, verbose error leakage, unauthenticated WebSocket rejection, authenticated WebSocket malformed/oversized/unexpected message handling, CORS/CSP headers, rate-limit header coverage, static secret-risk indicators, and high/critical dependency audit findings.

The PRD manual-review fields are sourced from `audit/manual/security-review.json`. If that reviewer-owned JSON artifact is missing or incomplete, the corresponding Category 8 requirement rows are intentionally marked incomplete even when automated probe evidence exists.

It is intentionally non-destructive and records reproduction steps and observed status codes in structured JSON.
