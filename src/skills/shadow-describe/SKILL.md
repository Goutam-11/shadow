---
name: shadow-describe
description: Write a pull-request body in the repository template from the current diff without inventing validation results. Use when the user asks to describe a PR or fill the PR template.
---

# shadow-describe

1. Run `shadow describe --format json`.
2. If it exits nonzero, print the error and stop.
3. Use `body` as the PR body. It already contains the template headings, one mermaid block, and the placeholder validation row `| _to fill_ | _to fill_ | _to fill_ |`.
4. Never replace the placeholder row with invented commands or results. The author fills it with real output.
5. `--post` writes the body only when the existing PR body has `<!-- shadow:describe -->`; otherwise print the refusal. Without `--post`, print the body.
6. Do not approve or commit.
