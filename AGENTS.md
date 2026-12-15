# AGENTS.md

**Read `docs/PLAN.md` before changing anything.** Its decision table (D1–D29) is the contract: a change that contradicts a row is rejected unless the same PR edits the row and states the reason in the diff. A chat message does not amend the table.

## What this repo is

`shadow` is a personal pull-request reviewer with two surfaces on one engine:

- **GitHub PR review** — walkthrough comment, inline comments with committable suggestions, a gating check run, delta-only re-reviews.
- **Agent skills** — `shadow-review`, `shadow-describe`, `shadow-pr`. They run the CLI and interpret its JSON; `shadow-review` also carries the agent-side review protocol. No model prompt text lives in a skill.

Model access is the OpenCode Go API (`https://opencode.ai/inference/go`, OpenAI-compatible, bearer `OPENCODE_API_KEY`). One user, repos he owns. Not a product.

## Commands

```bash
bun install                 # install dev deps (typescript, @types/bun)
bun test                    # unit tests — deterministic, no network
bunx tsc --noEmit           # typecheck; CI runs this
bun run build               # compiled single-file binary -> dist/shadow
bun src/cli.ts --version    # 1.0.0 — the fresh-checkout check
bun src/cli.ts config check # resolved config + the source of each value
OPENCODE_API_KEY=... bun src/cli.ts review  # live local diff -> model report
GH_TOKEN=... bun src/cli.ts review --post  # write the report to the branch's PR
bun src/cli.ts describe --format json      # PR body sections, never invented validation
bun src/cli.ts pr <n> review|describe|ask  # PR commands (checkout the PR head first)
bun src/cli.ts skills install [--target dsh|opencode]
SHADOW_LIVE=1 OPENCODE_API_KEY=... bun test test/live.test.ts  # opt-in live check
gh pr checks <n> --watch    # the shadow check run gates the PR
```

`bun run check` runs typecheck and tests together. CI installs the pinned
toolchain (`ruff`, `eslint`, `biome`, `mypy`, `semgrep`, `gitleaks`,
`osv-scanner`); `tsc` comes from the dev dependencies.
`test/tools-integration.test.ts` exercises every real CLI and skips only when
its binary is absent. `osv-scanner` is pinned in both `ci.yml` and `review.yml`
to `TOOL_PINS.osv` (2.7.1); a version mismatch is a clean skip with a note, so
bumping the pin means editing three places: `src/tools/shared.ts`, `ci.yml`,
`review.yml`.

## Current state (2026-12-05)

| Phase | State |
| --- | --- |
| 0 — Skeleton | **done**: package.json, tsconfig, `--version`/`--help` and per-command help, layered config loader (`src/config/`, facade `src/config.ts`), CI, `.review.yml` |
| 0 remaining | — |
| 1 — Diff + tools | **done**: `src/git/` diff/classify/caps, `src/tools/` runners + ruff findings, `src/report/` md/json, `test/fixtures/seeded-bug` |
| 2 — Model + walkthrough | **done**: prompt/model/validation/md walkthrough; recorded and live `deepseek-v4.1-flash` runs pass |
| 3 — GitHub posting | **done**: `src/github/` REST writer, `src/action/` routing/posting, `review.yml`, check run + status fallback, marker dedupe, delta re-review, suggestion anchors; live on #11 and throwaway #12 |
| 4 — Skills + describe | **done**: three embedded `SKILL.md` sources, `shadow skills install`, `describe`, `pr review|describe|ask`; live `describe` run and DSH install |
| 5 — Hardening | **in progress**: GitHub App identity with a `github-actions[bot]` fallback (D24), inline noise policy, Biome + local Semgrep rules; SARIF, request guard and skip labels remain. Distribution is tagged `v1.0.0` with a moving `v1` |

A local `.env` holds `OPENCODE_API_KEY` (gitignored, mode 600); it must never be committed. CI uses the recorded response and does not need the key.

## Non-negotiables

1. **Do not re-decide a `D` row.** Amend it in a PR that edits `docs/PLAN.md` §1 and explains why in the diff.
2. **Single-writer rule.** `src/git/` (through the `src/git.ts` facade) is the only code that shells out to `git`; `src/github/` is the only one that mutates GitHub; `src/report/` is the only serialiser; `src/model/` is the only model caller. Everything else consumes typed objects.
3. **Model output is untrusted input.** Parse it, validate against the schema, and drop any finding whose `path`/`line` is not inside the changed hunks. Never post an unvalidated finding, never execute anything a model returns.
4. **No new runtime dependency** without a line in the PR body saying why. Dev dependencies need the same justification.
5. **Never auto-approve a PR, never commit from `fix`.** The bot may pass a check; it may not approve.
6. **No `DESIGN.md`.** The surfaces are GitHub's renderer and a terminal.
7. **Do not add a second model vendor.** The Go endpoint is the plan (D4).
8. **A failed review must never look like a clean review.** Failure posts a comment and fails the check (D10, D27).

## Conventions

- Trunk-based: `main` is the only long-lived branch; work happens on `<type>/<scope>` and merges by squash. One logical change per PR.
- Conventional Commits; the PR title becomes the squash commit, so it follows the same rules.
- PR bodies follow `.github/pull_request_template.md`: Why / What changed / Visuals (one mermaid diagram) / Validation and proof (real commands and real output) / Risk and rollback.
- Tests use `bun:test`. Anything touching the model uses a recorded response from `test/recorded/` so CI stays deterministic; live-model tests are opt-in behind `SHADOW_LIVE=1`.
- Exit codes are interface: `0` success, `2` bad usage or invalid config, `4` request-budget guard.

## File map (what each future module owns)

| Path | Owns | Phase |
| --- | --- | --- |
| `src/action/` (facade `src/action.ts`) | event routing, PR commands, publish, checks, failures, markers | 3 |
| `src/cli/` (facade `src/cli.ts`) | argument parsing, help, command handlers | 0–2 |
| `src/config/` (facade `src/config.ts`) | `.review.yml` schema, defaults, layered merge/validation | 0 |
| `src/context/` (facade `src/context.ts`) | bounded repo context from the diff: imports, callers, nearest test | 5 |
| `src/describe/` (facade `src/describe.ts`) | `describe` / `ask` pipeline and output parsing | 4 |
| `src/git/` (facade `src/git.ts`) | merge-base, diff, refs, classification, caps | 1 |
| `src/github/` (facade `src/github.ts`) | typed REST client; the only GitHub writer | 3 |
| `src/model/` (facade `src/model.ts`) | Go client, retry, request accounting | 2 |
| `src/prompt/` (facade `src/prompt.ts`) | review/describe/ask prompts, diff rendering | 2 |
| `src/report/` (facade `src/report.ts`) | report types, formulas, md/json/walkthrough serialisers | 1–2 |
| `src/review/` (facade `src/review.ts`) | review pipeline, model-output parser, report builder, mermaid | 1–2 |
| `src/tools/` (facade `src/tools.ts`) | tsc/eslint/biome/ruff/mypy/semgrep/gitleaks/osv runners | 1 |
| `src/verify/` (facade `src/verify.ts`) | one refutation pass over candidate model findings | 5 |
| `src/skills/` | three `SKILL.md` sources | 4 |
| `src/skills.ts` | embedded skill sources + `skills install` | 4 |
| `src/README.md` | source layout, dependency direction and boundary rules | — |
| `test/fixtures/` | `seeded-bug` and `clean` fixture repos | 1 |

## Traps worth knowing before you touch code

- `~/personal-projects/Shadow` (capital S) is an Obsidian vault and sits next to this repo. Fine on btrfs, broken on any case-insensitive filesystem — never clone this repo onto one.
- The Go API has no vendor SDK. Use `fetch`; do not add an SDK dependency for it. Chat requests must send `x-opencode-session` (one stable id per conversation) and a self-identifying `user-agent`; the API returns `400 MissingSessionID` without them.
- `response_format: json_object` is assumed, not verified per model (M3). Fall back to extracting the first fenced JSON block.
- Check runs need `checks: write`; fall back to a commit status if the workflow lacks it (M4). GitHub caps annotations at 50 per request; `CheckReporter` chunks them and annotates only paths present at `head_sha`.
- `deepseek-v4.1-flash` is a reasoning model: `completion_tokens` includes `reasoning_tokens`, so an 8k cap can be spent entirely on reasoning and return empty `content`. The client sends `reasoning_effort: "none"` (and drops it on a 400) so the 8k budget is the JSON. Without it a 1,500-line diff times out or returns nothing.
- The marker SHA is the only state. A delta review sees only the new commit: prior findings whose anchor line is unchanged stay open and are carried into the report/check, and `fixed in <sha>` replies require a true delta where the prior comment's anchor line falls inside a changed range (`changedRanges`). A touched file with an unchanged anchor is not fixed; an unknown diff claims nothing, and full/force-push reviews never claim a finding fixed.
- Mermaid flowchart labels are not JavaScript: `A[add(left, right)]` is a parse error. `sanitiseMermaidLabels` walks bracket/brace/round/edge labels with a balanced scanner (array subscripts and quoted pipes included), skipping front matter and comments; sequence diagrams are left alone.
- `shadow describe` never takes validation results from the model: `renderDescribeBody` always emits the `| _to fill_ |` row. The describe output is untrusted JSON like a review.
- The three `SKILL.md` files are embedded with Bun text imports, so `skills install` works from the compiled binary. No model system prompt lives in a skill (D17); `shadow-review` carries the agent-side protocol (security/correctness/test/design lenses, verification, reporting) and the model prompt stays in `prompt.ts`.
- `@shadow describe` patches the PR body only when it already contains `<!-- shadow:describe -->`; `@shadow ask` strips `@`-mentions from the answer before posting.
- The `review.yml` guard job blocks fork PRs before checkout. Same-repo PR code is trusted (D6, one owner); do not add a machine account or a PAT to "fix" that. The optional App token below is for write authorship only, never for the guard.
- Bot identity is a single-user GitHub App (D24). `review.yml` mints an installation token with `actions/create-github-app-token@v3` only when `SHADOW_APP_ID` + `SHADOW_APP_PRIVATE_KEY` exist, and passes it as `GITHUB_TOKEN` (`shadow-sama-bot[bot]`); without them it falls back to `github.token` (`github-actions[bot]`). Never print or commit the private key. Setup: `docs/GITHUB_APP.md`.
- `biome.json` (linter preset, formatter off) and `.semgrep.yml` (offline local rules) are what make those tools actually run. The tool runner only lints **changed** files, so a PR that touches no TS/JS shows `no JavaScript/TypeScript files changed`. Semgrep intentionally uses only a local rules file; never point it at a network registry in CI. The reusable workflow copies shadow's `.semgrep.yml` into a consumer checkout with no local rule file (target rules win) and labels the walkthrough note `using shadow's rules (no target config)` only when the copied file matches the shadow source. Deterministic tool evidence is capped at 20 findings per tool and 50 overall in the fixed runner order `tsc` → `eslint` → `biome` → `ruff` → `mypy` → `semgrep` → `gitleaks` → `osv`, with rule/path/line/side dedupe (higher severity wins) and overflow/duplicate counts in the tool note; prompts show at most 50 tool findings, and the walkthrough lists at most 50 extra findings with an overflow row plus a hard 60,000-character backstop.
- The review walkthrough has a visible `Assessment` (Change/Security/Correctness/Tests/Not verified) separate from the collapsed tool notes. The model also receives the PR title/body in an untrusted `<pr_intent>` block; keep that fencing if you touch `prompt.ts`.
- Inline noise is capped by `budget.maxInlineComments` (default 5, hard cap 20): only blockers and majors with a committable suggestion go inline; everything else is collapsed in the walkthrough but still annotated on the check. `publishReview` clamps a repo value above 20. Do not raise `MODEL_FINDING_CAP` (20) to change this.
- `.review.yml` `feedback:` is the only dismissal store (P5, #25). A matching finding is suppressed while the file at `path` is unchanged since `sha`; without `sha` the entry is permanent until removed; a change to the path re-opens it. The comparison is against the working tree, which equals the reviewed PR head in CI's clean checkout and is the local review's own input — so a dirty local edit re-opens a dismissal. `src/review/feedback.ts` resolves the list (read-only git via `contentUnchangedAtCommit`) and drops matches after validation, so the model's `<dismissed>` context is a hint, not the enforcement. Never add hidden dismissal state: D11 stays stateless (D21 covers the policy list).
- The GitHub action reads the repo layer of `.review.yml` from the PR base revision, not the PR head checkout (`loadActionPolicy` in `src/action/main.ts`, `readFileAtRevision` in `src/git/`); a PR cannot disable its own tools, rules, feedback or instructions. Local CLI commands still load the working-tree config. A PR whose head `.review.yml` differs from base gets a walkthrough note and its config change is reviewed as diff data. `loadConfig({ repoConfig })` is the explicit-revision override.
- GitHub Free includes $12/month of Actions compute on private repos; public repos are free. A review must fit in a few minutes.
- `bunx shadow` is a consumer-installed check, not a fresh-checkout check: `bunx` looks in the current project's `node_modules/.bin` or the registry. In this checkout use `bun src/cli.ts --version`; the installed binary is `shadow --version`.
- `gh` here is 2.97.0 authenticated as `Goutam-11`. SSH pushes fail in this environment; use HTTPS (the credential helper is configured).

## Definition of done for a phase

The acceptance criterion in `docs/PLAN.md` §9 is met, `bun run check` is green, and the PR body quotes the actual command output that proves it. A checklist item marked without evidence is not done.
