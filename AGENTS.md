# Repository Agent Instructions

## Engineering Style

* Prefer modular design with small, cohesive units and clear ownership boundaries.
* Prefer SOLID principles where they reduce coupling or improve testability.
* Prove changes with reviews, tests, and verification artifacts that fit the risk of the work.
* Match existing project patterns before creating new ones.
* Work in intelligent increments.
* If an implementation plan needs to change, explain the reason and tradeoff.
* Do not make deterministic demo behavior that masks failures in real application paths.
* No shortcuts.

## Ship Issue Tracking

Ship is the source-of-truth issue tracker for non-trivial work in this repo.

* Before implementation, find an existing Ship issue for the task or create one through the Ship MCP server.
* Add or maintain a useful issue body with scope, done criteria, verification evidence, and relevant links.
* Move the issue to `in_progress` when starting substantial work.
* Update the issue as scope changes, blockers appear, or evidence is produced.
* Mark issues `done` only after verification passes and evidence is recorded.
* Prefer MCP tools such as `ship_get_issues`, `ship_post_issues`, `ship_patch_issues_by_id`, and `ship_patch_documents_by_id` over direct database edits or ad hoc API calls.
* If native Ship MCP tools are not exposed in the current Codex session, use the MCP stdio client pattern documented in `docs/ship-agent-integration.md`.
