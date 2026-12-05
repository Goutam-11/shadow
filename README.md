# shadow

**A personal pull-request reviewer with CodeRabbit-like reviews, on infrastructure you already pay for.**

**Status: phase 1 complete.** `shadow review --format json` runs the local diff, classifies and caps files, runs the deterministic tools, and emits the report; no model or network call is involved yet. The real CLI parsers for tsc, eslint, biome, ruff, mypy, semgrep and gitleaks are covered by integration tests. [`docs/PLAN.md`](docs/PLAN.md) is the contract.

Two surfaces, one engine:

- **GitHub PR review** — a walkthrough comment (summary, changed-file table, one mermaid diagram, effort), inline comments with committable suggestions, a `shadow` check run, and delta-only re-reviews after a fix commit.
- **Agent skills** — `shadow-review`, `shadow-describe`, `shadow-pr`, each a `SKILL.md` that loads in DSH, OpenCode or any agent that reads skills. They call the same binary, so local and CI agree about the same code.

Deterministic linters (eslint/biome, tsc, ruff, mypy, semgrep, gitleaks) run first and hand their findings to the model as evidence rather than letting it guess.

Model access is the [OpenCode Go](https://opencode.ai/docs/go/) API (`https://opencode.ai/inference/go`, bearer `OPENCODE_API_KEY`) — no second vendor key.

Not a product: one user, repos he owns. No dashboard, no GitHub App, no auto-approve, no triage queue.

## Layout

- `docs/PLAN.md` — decision table (D1–D29), architecture, schema, flows, formulas, UI states, risks, phases, open micro-decisions.

## License

MIT
