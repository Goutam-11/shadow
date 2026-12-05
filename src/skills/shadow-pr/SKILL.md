---
name: shadow-pr
description: Review or describe a specific pull request from a local checkout, and write only with --post. Use when the user gives a PR number.
---

# shadow-pr

1. Check out the PR head. The CLI refuses when `HEAD` is not the PR head.
2. Print: `shadow pr <number> review --format json` or `shadow pr <number> describe --format json`.
3. Write: add `--post`. `shadow pr <number> describe --post` patches the body only when it has `<!-- shadow:describe -->`.
4. Never approve. A failed command is not a clean review; print the error.
