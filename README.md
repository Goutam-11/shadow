<p align="left">
  <img src="assets/shadow-mark.svg" width="56" height="56" alt="shadow — a hooded watcher">
</p>

# shadow

**A personal pull-request reviewer with CodeRabbit-like reviews, on infrastructure you already pay for.**

**Status: phase 5 in progress.** Phase 4 is merged; this slice posts as the `shadow` GitHub App when the App secrets exist and caps inline comments. `shadow review` builds a numbered-hunk prompt, calls the OpenCode Go API (`deepseek-v4.1-flash`) through a plain `fetch` client, validates model output against hunk anchors, and renders the walkthrough with one mermaid diagram. Recorded responses cover CI; the live run is opt-in behind `SHADOW_LIVE=1` and `OPENCODE_API_KEY`. [`docs/PLAN.md`](docs/PLAN.md) is the contract.

Two surfaces, one engine:

- **GitHub PR review** — a walkthrough comment (summary, a visible security/correctness/test assessment, changed-file table, one mermaid diagram, effort), inline comments with committable suggestions, a `shadow` check run, and delta-only re-reviews after a fix commit. With `SHADOW_APP_ID` + `SHADOW_APP_PRIVATE_KEY` the writes are authored by `shadow-sama-bot[bot]`; without them the workflow falls back to `github-actions[bot]` via `GITHUB_TOKEN` (D24, setup in [`docs/GITHUB_APP.md`](docs/GITHUB_APP.md)). Inline comments are limited to blockers and majors with a committable suggestion (default 5, hard cap 20); the rest are collapsed into the walkthrough and still annotated on the check.
- **Agent skills** — `shadow-review`, `shadow-describe`, `shadow-pr`, installed with `shadow skills install` (three `SKILL.md` files under `~/.agents/skills` or `.opencode/skills`). They call the same binary, so local and CI agree about the same code.
- **Local describe / PR commands** — `shadow describe` emits the PR template with one mermaid diagram and an empty validation table; `shadow pr <n> review|describe|ask` runs the same pipeline from a PR checkout and writes only with `--post`.

Deterministic linters (eslint/biome, tsc, ruff, mypy, semgrep, gitleaks) and an optional OSV dependency-CVE scan run first and hand their findings to the model as evidence rather than letting it guess.

## Use in another repo

The GitHub surface is a reusable workflow; nothing else needs to be installed
in the target repo. The CLI can generate both setup files:

```bash
shadow init
gh secret set OPENCODE_API_KEY --repo <owner>/<repo>
```

`shadow init` writes a minimal `.review.yml` and
`.github/workflows/shadow.yml` from checked-in templates, refuses to overwrite
without `--force`, and prints the remaining commands (the model key, optional
App secrets and `gh label create shadow:skip`). It supports `--dry-run`,
`--config-only` and `--workflow-only`, and never calls GitHub. The generated
workflow is:

```yaml
name: shadow

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

jobs:
  shadow:
    permissions:
      contents: read
      pull-requests: write
      issues: write
      checks: write
      statuses: write
    uses: Goutam-11/shadow/.github/workflows/review.yml@v1
    secrets: inherit
```

and set `OPENCODE_API_KEY` in that repo. The `permissions` block must sit on the
calling job: GitHub passes the caller's token permissions to the called workflow
as a ceiling. `@v1` is the moving major tag (`v1.0.2` today); pin a full tag or a
SHA if you want an exact ref. Full steps, `.review.yml`, and troubleshooting:
[`docs/SETUP.md`](docs/SETUP.md); the complete config reference is
[`docs/.review.example.yml`](docs/.review.example.yml).

For the local CLI and agent skills, download `shadow-linux-x64` from
[releases](https://github.com/Goutam-11/shadow/releases), put `shadow` on
`PATH`, then run `shadow init` from the target repo. The skills invoke
`shadow` from `PATH`; `shadow skills install` warns when it is missing. Release
setup and checkout build instructions: [`docs/SETUP.md`](docs/SETUP.md).

Model access is the [OpenCode Go](https://opencode.ai/docs/go/) API (`https://opencode.ai/inference/go`, bearer `OPENCODE_API_KEY`) — no second vendor key.

Not a product: one user, repos he owns. No dashboard, no multi-tenant GitHub App, no auto-approve, no triage queue.

## Layout

- `docs/PLAN.md` — decision table (D1–D29), architecture, schema, flows, formulas, UI states, risks, phases, open micro-decisions.
- `docs/GITHUB_APP.md` — one-time setup for posting as `shadow-sama-bot[bot]`, plus the `github-actions[bot]` fallback.
- `docs/SETUP.md` — how another repository calls the reusable workflow, the `permissions` ceiling, `.review.yml`, and local CLI use.
- `docs/REVIEW-COMPARISON.md` — capability comparison with CodeRabbit, PR-Agent and adjacent tools, plus a prioritised gap roadmap.
- `biome.json` — Biome linter preset (formatter off) so the review actually runs Biome on changed TS/JS files.
- `.semgrep.yml` — fifteen offline local Semgrep rules (eval/shell exec, injection sinks, unsafe deserialization, TLS verification, hardcoded credentials); network rules stay off.
- `assets/shadow-mark.svg` — the hooded watcher mark used in the README and the brand sheet; `shadow-mark.png` is its 512 px App avatar.
- `assets/shadow-icon.svg` — the 16 px eye used in the walkthrough header and the check.
- `opendesign/mockups/shadow-logo/` — the light/dark brand sheet, the size test and the usage notes.
- `src/skills/` — the three `SKILL.md` sources, embedded into the binary by `src/skills.ts`.
- `src/README.md` — module layout: domain folders with thin root facades, the single-writer boundaries, and the dependency direction.

## License

MIT
