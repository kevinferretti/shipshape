---
name: prd-gaps
description: Review for gaps with PRD and output findings. Only invoke when explicitly called.
---

For the given PRD file, identify any gaps between our repo and the requirements from the PRD.

Approach our final product with a skeptical mindset. Try to find ways that a strict grader could say we did not satisfy the requirements.

You don't have to run any evals or tests, but you can look at evals/tests.

Output your findings to the path provided by the calling workflow. In GitLab CI,
that path is configured by `SKILL_OUTPUT_ARTIFACT`.
