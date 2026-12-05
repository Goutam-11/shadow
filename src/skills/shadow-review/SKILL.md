---
name: shadow-review
description: Review the current changes with shadow, then verify and extend the findings for security, correctness, tests and design. Use when the user asks for a code review, a diff review, or "review my changes".
---

# shadow-review

Shadow's JSON is evidence, not the whole review. Run it, then verify its findings and do an independent pass.

## 1. Run shadow

- `shadow review --format json` — working tree against `origin/main`
- `shadow review --staged --format json` — staged changes
- `shadow review --branch <ref> --format json` — another base
- Nonzero exit: print the error and stop. A failed run is not a clean review.
- Read `summary` (verdict, counts), `diff`, `walkthrough`, and `findings` (severity, path, line, title, body, evidence, suggestion).

## 2. Independent pass

Read the changed files and the code around them. Check each lens; report only what you can point to:

- Security: trust boundaries, authorization, input validation, injection (shell, SQL, template), path traversal, SSRF, secrets in code or logs, unsafe deserialization or eval, dependency and environment trust.
- Correctness: empty/null/undefined, bounds, error paths, ordering, state transitions, concurrency, idempotency, cleanup, API and contract compatibility, migrations, data loss.
- Tests: are the changed behaviours covered? Do the tests assert outcomes rather than implementation? Which negative or edge cases are missing?
- Performance: unbounded work, N+1 queries, blocking calls, memory growth.
- Design: wrong layer, duplicated logic, leaky abstraction, public API, naming, dead code.

For each candidate issue, verify it: read the call sites, check the type or contract, or run a focused test or repro. Do not report a guess. Check whether shadow already has it; do not duplicate.

## 3. Reconcile

- Keep shadow findings you can confirm.
- Drop or mark false positives, with the evidence that disproves them.
- Add issues shadow missed, especially cross-file and security ones.
- If shadow reports clean but you find a blocker, say so.

## 4. Report

Verdict first: `request changes`, `comment`, or `clean`, plus one line on why.

Then each blocker and major:

```
[blocker] path:line — title
Why: <what breaks, who is exposed>
Fix: <concrete change>
Evidence: <code path, test name, or reproduction>
```

Then minors and nits as one line each. Then:

- `Improvements:` non-blocking design, test or performance suggestions, separate from defects.
- `Coverage:` what you checked per lens and what you could not verify (for example no runtime execution or tests not run).

No praise, no emoji, no restating the diff. Never approve, commit, or apply a suggestion. `--post` is the only write path, and only when the user asks.
