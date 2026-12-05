---
name: shadow-review
description: Review the current changes with shadow and report verdict-first findings. Use when the user asks for a code review, a diff review, or "review my changes".
---

# shadow-review

Run the installed `shadow` binary. The binary does the review; do not review the diff yourself and do not invent findings.

1. Run one of:
   - `shadow review --format json` — working tree against `origin/main`
   - `shadow review --staged --format json` — staged changes
   - `shadow review --branch <ref> --format json` — another base
2. If the command exits nonzero, print its stderr and stop. A failed run is not a clean review.
3. Parse the JSON report (`docs/PLAN.md` §4). Print, in order:
   - `verdict: <summary.verdict> · effort <summary.effort>/5 · <counts>`
   - one line per finding, blockers first: `<SEVERITY> <path>:<line> <title>`
   - `next: shadow fix --from <report.json> --dry-run` when there are findings
4. When `findings` is empty and `summary.verdict` is `clean`, print `no findings`.
5. Do not apply fixes, commit, approve, or call GitHub. `shadow fix` is explicit and local; `--post` is the only write path.

Use `findings[].suggestion` only to describe the proposed replacement; never apply it.
