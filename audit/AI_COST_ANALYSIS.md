# AI Cost Analysis

This audit records Plugforge AI and platform cost assumptions for the PRD. The
platform itself does not invoke LLMs; AI cost is attributed only to user-driven
agent turns that access Ship through OAuth, the SDK, and the public API.

## Development Spend

Direct project-specific AI tool spend: `$0.00`.

No metered API usage, project-specific credits, or separately billed AI services were used for this work. AI assistance was available through existing tooling, so there was no separate incremental cost attributable to this project.

The Epic 7 agent rewire did not add a platform-side LLM call path. The expected
token shape remains one user-initiated agent turn to one external LLM request,
with the same prompt and completion budget the agent already used before the
rewire. Any future metered LLM spend should be tracked separately from platform
compute because platform API traffic can grow without increasing LLM volume.

## Development And CI Cost Model

These figures are planning estimates, not invoices. They use a conservative
`$0.008` per Linux CI minute planning rate and the CI jobs currently documented
in `.gitlab-ci.yml` and `docs/plugforge-mvp-evidence.md`.

| Cost source | Current repo evidence | Unit assumption | Estimated cost |
| --- | --- | --- | --- |
| TTFE CI drill | `verify:ttfe` runs `pnpm drill ttfe`, has `retry: 0`, keeps `artifacts/ttfe-drill.*`, and enforces `SHIP_TTFE_MAX_ELAPSED_MS=60000`. | 10-15 CI minutes per enabled merge-request run including install, shared build, migrations, Postgres readiness, and the sub-60-second drill script. 20 PR runs/week. | `$1.60-$2.40/week`; `$6.40-$9.60/month`. |
| OAuth authorization-code browser tests | Full Playwright regression is opt-in through `verify:playwright_regression`; OAuth auth-code coverage launches Chromium and exercises browser consent/token exchange. | 3-6 browser launches per regression run, 8-12 CI minutes per enabled run, 5 enabled runs/week while hardening OAuth. | `$0.32-$0.48/week`; `$1.28-$1.92/month`. |
| OpenAPI generation and validation | `plugforge:openapi:check` generates the SDK/OpenAPI output and fails on `docs/openapi.json` drift. | 1-2 CI minutes per relevant PR for schema generation, OpenAPI 3.1 validation, and SDK parity checks. 20 relevant PR runs/week. | `$0.16-$0.32/week`; `$0.64-$1.28/month`. |
| Delivery-log storage and egress in CI/demo | TTFE and live-evidence jobs keep delivery artifacts for 30 days; developer portal demo reads delivery logs and replays deliveries. | 2-4 deliveries per drill, 5 KB stored per delivery row including payload, headers, status attempts, and audit metadata. 600 drill/demo runs/month. | About 6-12 MB/month stored before artifact compression; effectively `$0` at PRD demo scale. |
| Direct LLM/API spend during implementation | No project-specific metered LLM API key, cloud credit, or model invoice was used. | `$0.00` actual direct spend recorded in this audit. | `$0.00`. |

### CI Limitations

- CI minute estimates are based on job definitions and expected enablement, not
  a provider invoice. Actual cost depends on the runner plan, cache hit rate,
  concurrent services, and how often opt-in verification jobs are enabled.
- The TTFE script target is under 60 seconds, but the billed job also includes
  dependency install, workspace builds, database startup, and migrations.
- OAuth browser test cost is separated because Chromium startup is the expensive
  part; device-grant and token-route unit tests are cheaper Vitest coverage.
- OpenAPI overhead should stay small, but it must remain a hard failure rather
  than a warning because spec drift directly breaks SDK consumers.

## Production Projection Assumptions

The table below keeps the PRD tier shape and makes the hidden assumptions
explicit.

| Assumption | Value |
| --- | --- |
| API traffic per user | 200 public API requests/day across CLI, portal, SDK, and agent access. |
| Write ratio | 10% of API requests create or update resources that can emit webhook events. |
| Webhook fanout ratio | 2.5 deliveries per write operation on average: one first-party CLI/dev portal subscription, one installed app, and intermittent second app/subscriber overlap at higher tiers. |
| Active agent rate | 10% of users/day use agent features, matching the PRD baseline production examples. |
| Agent turns | 5 turns per active agent user/day. |
| LLM call policy | One external LLM request per agent turn. The platform does zero LLM work outside those user turns. |
| Delivery-log retention | 30 days for delivery log rows so developers can debug recent failures and replay from the portal. |
| Audit-log retention | 90 days for OAuth/public API audit rows because access history is security evidence. |
| Storage size | 5 KB per delivery-log row and 1 KB per audit-log row after payload/header truncation and metadata indexing. |
| Egress size | 3 KB per webhook delivery attempt plus 10% retry overhead at steady state. |

## Production Cost Projections

Platform-layer cost scales with public API traffic, webhook delivery, retained
logs, and egress. Agent LLM cost scales with active agent use, not total platform
traffic.

| Tier | API requests/day | Webhook deliveries/day | Agent LLM calls/day | Retained delivery log | Retained audit log | Est. egress/month | Est. platform + agent cost/month |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 users | 20,000 | 5,000 | 50 | 0.75 GB | 1.80 GB | 0.50 GB | `$2-$8` |
| 1,000 users | 200,000 | 50,000 | 500 | 7.50 GB | 18.00 GB | 4.95 GB | `$15-$50` |
| 10,000 users | 2,000,000 | 500,000 | 5,000 | 75.00 GB | 180.00 GB | 49.50 GB | `$80-$250` |
| 100,000 users | 20,000,000 | 5,000,000 | 50,000 | 750.00 GB | 1,800.00 GB | 495.00 GB | `$500-$1,500` |

### Projection Notes

- The estimated monthly cost range intentionally follows the PRD projection
  bands. It includes application compute, queueing, database/storage growth,
  webhook egress, and agent-attributable LLM usage.
- Agent LLM calls are calculated as `users * 10% active agent rate * 5 turns`.
- Delivery-log storage is calculated as `deliveries/day * 30 days * 5 KB`.
- Audit-log storage is calculated as `API requests/day * 90 days * 1 KB`.
- Egress is calculated as `deliveries/day * 30 days * 3 KB * 1.10` to include
  normal retry overhead. A failing subscriber can exceed this; production needs
  retry caps, dead-letter queues, and subscriber-level rate limits to bound it.
- LLM costs can dominate the high tier if active agent rate or turns/user/day
  rise above the 10% and 5-turn PRD baseline assumptions. Platform traffic alone should not
  trigger LLM spend.
- Storage estimates assume delivery payload truncation. Retaining full document
  payloads or response bodies would materially increase storage and privacy
  risk, so production logs should keep metadata plus bounded excerpts.
- The current in-memory queue is acceptable for the PRD demo shape but is not a
  durable production cost boundary. A managed queue or Redis-backed queue should
  be sized before serving sustained high-tier fanout.

## Reflection

AI assistance was most useful for navigating the codebase, finding relevant files, summarizing failing tests, and keeping audit evidence organized. It helped reduce time spent on repetitive inspection and documentation tasks.

It was less useful as a source of truth for project-specific behavior. The important claims still needed to be checked against the repository, local tests, audit scripts, and generated artifacts before they could be trusted.
