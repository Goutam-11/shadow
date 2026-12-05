<p align="left">
  <img src="assets/shadow-mark.svg" width="56" height="56" alt="shadow">
</p>

# shadow

**A personal pull-request reviewer with CodeRabbit-like reviews, on infrastructure you already pay for.**

**Status: phase 4 complete.** `shadow review` builds a numbered-hunk prompt, calls the OpenCode Go API (`deepseek-v4.1-flash`) through a plain `fetch` client, validates model output against hunk anchors, and renders the walkthrough with one mermaid diagram. Recorded responses cover CI; the live run is opt-in behind `SHADOW_LIVE=1` and `OPENCODE_API_KEY`. [`docs/PLAN.md`](docs/PLAN.md) is the contract.

Two surfaces, one engine:

- **GitHub PR review** — a walkthrough comment (summary, changed-file table, one mermaid diagram, effort), inline comments with committable suggestions, a `shadow` check run, and delta-only re-reviews after a fix commit. GitHub writes use `github-actions[bot]` through `GITHUB_TOKEN` (D24); `shadow` is the check-run name and the comment brand.
- **Agent skills** — `shadow-review`, `shadow-describe`, `shadow-pr`, installed with `shadow skills install` (three `SKILL.md` files under `~/.agents/skills` or `.opencode/skills`). They call the same binary, so local and CI agree about the same code.
- **Local describe / PR commands** — `shadow describe` emits the PR template with one mermaid diagram and an empty validation table; `shadow pr <n> review|describe|ask` runs the same pipeline from a PR checkout and writes only with `--post`.

Deterministic linters (eslint/biome, tsc, ruff, mypy, semgrep, gitleaks) run first and hand their findings to the model as evidence rather than letting it guess.

Model access is the [OpenCode Go](https://opencode.ai/docs/go/) API (`https://opencode.ai/inference/go`, bearer `OPENCODE_API_KEY`) — no second vendor key.

Not a product: one user, repos he owns. No dashboard, no GitHub App, no auto-approve, no triage queue.

## Layout

- `docs/PLAN.md` — decision table (D1–D29), architecture, schema, flows, formulas, UI states, risks, phases, open micro-decisions.
- `assets/shadow-mark.svg` — the mark used in the README and the walkthrough header (PNG preview alongside).
- `opendesign/mockups/shadow-logo/` — the mark's light/dark brand sheet and usage notes.
- `src/skills/` — the three `SKILL.md` sources, embedded into the binary by `src/skills.ts`.

## License

MIT
