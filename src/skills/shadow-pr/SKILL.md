---
name: shadow-pr
description: Review or describe a specific pull request from a local checkout, and write only with --post. Use when the user gives a PR number.
---

# shadow-pr

1. Check out the PR head. The CLI refuses when `HEAD` is not the PR head.
2. Review: `shadow pr <number> review --format json`. Then apply the shadow-review protocol: verify the findings, run the security/correctness/test/design pass, and report verdict-first with evidence. Do not stop at the finding titles.
3. Describe: `shadow pr <number> describe --format json`.
4. Write: add `--post`. `shadow pr <number> describe --post` patches the body only when it has `<!-- shadow:describe -->`.
5. Never approve. A failed command is not a clean review; print the error.
