# Repository Agent Instructions

## Engineering Style

* Prefer modular design with small, cohesive units and clear ownership boundaries.
* Prefer SOLID principles where they reduce coupling or improve testability.
* Prove changes with reviews, tests, and verification artifacts that fit the risk of the work.
* Match existing project patterns before creating new ones.
* Work in intelligent increments.
* If an implementation plan needs to change, explain the reason and tradeoff.
* Do not make deterministic demo behavior that masks failures in real application paths.
* Do not commit with `--no-verify`. If a hook needs to be skipped, add or use an explicit, narrowly scoped skip mechanism that still runs the rest of the hooks.
* No shortcuts.

For info about gitlab CI automation, see /docs/codex-ci-automation.md
