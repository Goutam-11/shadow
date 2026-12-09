# Use shadow in another repository

shadow is consumed from this repository; it is not published to npm and has no
release binary yet. There are two install paths:

- **GitHub PR reviews** — your repo calls the reusable workflow. Nothing is
  installed: the workflow checks out the shadow source itself and runs it with
  Bun. This is the path most repos want.
- **Local CLI and agent skills** — run the CLI from a shadow checkout (or a
  `dist/shadow` binary) in the repo you want to review.

The caller job is nine lines — five permission keys plus `uses` and `secrets` —
and the whole file is about twenty with the triggers. It was written from
`.github/workflows/review.yml`; read the caveat at the end about what has and
has not been exercised end-to-end.

## 1. Add the model key

The workflow needs `OPENCODE_API_KEY` in the **calling** repository. It is the
only required secret.

```bash
gh secret set OPENCODE_API_KEY --repo <owner>/<repo>
```

Optional, only if you want comments and check runs authored by
`shadow-sama-bot[bot]` instead of `github-actions[bot]`: set `SHADOW_APP_ID` and
`SHADOW_APP_PRIVATE_KEY` in the calling repo too, and install the same GitHub
App there. See [`GITHUB_APP.md`](GITHUB_APP.md). Without them everything still
works under the workflow token.

## 2. Add the caller workflow

Create `.github/workflows/shadow.yml`:

```yaml
name: shadow

on:
  pull_request:
    types: [opened, synchronize, reopened]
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

Three details that decide whether it works:

- **`permissions` must be on the calling job.** GitHub documents that when
  `jobs.<job_id>.permissions` is omitted, the called workflow gets the
  repository's default `GITHUB_TOKEN` permissions, and the caller's token
  permissions are a ceiling the called workflow can only lower
  ([reusing workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)).
  A caller that leaves this block out usually gets a review job that cannot
  post comments or create the check.
- **Both triggers are required** for the full feature set: `pull_request` for
  the automatic review, `issue_comment` for `@shadow review|describe|ask`.
- **Pin a ref.** `@v1` is the moving major tag: it currently points at
  `v1.0.0` and is what `.github/workflows/review.yml` and `docs/GITHUB_APP.md`
  advertise. Pin `v1.0.0` or a commit SHA if you want an exact, immutable ref.

`secrets: inherit` forwards `OPENCODE_API_KEY`, `SHADOW_APP_ID` and
`SHADOW_APP_PRIVATE_KEY` when the caller defines them. Explicitly passing only
the model key also works and is stricter:

```yaml
    secrets:
      OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
```

## 3. Optional: `.review.yml`

The caller works with no config. A target repo can add `.review.yml` at its
root to tune the review (all keys optional; see PLAN §4 and this repo's
`.review.yml` as the reference example):

```yaml
version: 1
model: deepseek-v4.1-flash
review:
  skipDrafts: true
  instructions: |
    TypeScript on Bun. Never suggest a new runtime dependency.
  ignore: ["dist/**", "**/*.lock"]
  rules: { "ruff/F401": off }
  context: off      # off | auto — bounded cross-file context
  verify: off       # off | candidates — one extra refutation call per review
tools:
  eslint: auto
  semgrep: true
  gitleaks: true
  osv: auto
budget:
  maxRequestsPerHour: 40
  maxInlineComments: 5
feedback: []        # explicit dismissals, see below
```

`review.context: auto` adds local imports, callers and the nearest test for the
changed files; it costs about 1.6% more input tokens in the measured A/B.
`review.verify: candidates` spends a second model request per review, so it
halves the number of reviews the hourly model allowance supports.

`feedback:` entries suppress a known finding while the file is unchanged:

```yaml
feedback:
  - path: src/report/format.ts
    rule: style/line-length     # optional: without it, any rule on that path
    reason: "Formatter owns this width."
    sha: 9f2c1a4                # optional; without it the entry is permanent
```

An invalid `.review.yml` fails the run with exit 2 and names the key.

## 4. What a run looks like

```mermaid
sequenceDiagram
  participant GH as GitHub PR
  participant W as review.yml (your repo)
  participant S as shadow source
  GH->>W: pull_request opened/synchronize
  W->>W: guard: fork PR? draft? [skip shadow]?
  W->>S: checkout shadow source at the pinned ref
  W->>W: git diff, tools (tsc/eslint/ruff/semgrep/gitleaks/osv)
  W->>S: prompt (diff + tool evidence + optional repo context)
  S-->>W: validated findings
  W->>GH: walkthrough comment + inline suggestions
  W->>GH: check run `shadow` (fails only on a blocker)
```

- The check is named `shadow` and fails **only** on a `blocker`. A failed
  review is never silent: a failure comment is posted and the check fails.
- Inline comments are capped at `budget.maxInlineComments` (default 5); the rest
  stay in the collapsed walkthrough but still annotate the check.
- Re-reviews after a push are delta-only: the same comment is edited and
  vanished findings get `fixed in <sha>`.
- `@shadow review`, `@shadow describe`, `@shadow ask` work from a PR comment
  when the author is `OWNER`, `MEMBER` or `COLLABORATOR`.

## 5. Limits to know before you wire it up

- **Fork PRs are not reviewed.** The guard job refuses a PR whose head
  repository is not the base repository. That is deliberate (D6): the workflow
  executes the PR's own code for lint and tests, so only same-repo PRs are in
  the trust boundary.
- **The caller's permissions block is the ceiling** — see step 2.
- **Allowance:** `budget.maxRequestsPerHour: 40` is the documented default and
  the guard is still phase-5 work, so today the operator watches the allowance. A
  verified review spends two requests, so `review.verify: candidates` halves the
  number of reviews the allowance supports.
- **Test execution is opt-in and off by default** (`tools.tests`), and OSV only
  runs when the workflow installed the pinned binary — `review.yml` does, a
  local machine may not.
- **No sandbox.** Tests and linters run in the runner against the PR's own code.

## 6. Local use in another repo

From a shadow checkout:

```bash
bun src/cli.ts review              # md, current diff vs origin/main
bun src/cli.ts review --format json
bun src/cli.ts describe            # PR body sections, empty validation table
bun src/cli.ts skills install      # ~/.agents/skills; --target opencode for .opencode/skills
```

Or build once and call the binary from anywhere:

```bash
bun run build                      # dist/shadow
./dist/shadow review
```

`shadow skills install` writes `shadow-review`, `shadow-describe` and
`shadow-pr`; those skills drive the same pipeline, so a local review and a CI
review agree about the same code.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `workflow not found` | wrong ref, or the shadow repo is not public | use `@v1`, `@v1.0.0` or a SHA; the repo is `Goutam-11/shadow` (public) |
| Review job runs but posts nothing | caller's `permissions` block missing or too narrow | move the block onto the calling job, as in step 2 |
| `shadow could not review this PR: model …` + failed check | `OPENCODE_API_KEY` not set in the calling repo, or the model allowance is exhausted | `gh secret set OPENCODE_API_KEY`, or wait for the allowance window |
| `osv: skipped — not installed` | the binary is absent; a local run has no install step | use `review.yml` in CI, or install the pinned `osv-scanner` 2.7.1 |
| `findings must be an array` in the failure comment | model formatting failure, not a code bug | rerun the failed workflow |
| No review on a fork PR | the guard blocks fork PRs | expected; review same-repo PRs only |

## What is not verified

The reusable-workflow path is written from `.github/workflows/review.yml` and
its documented `workflow_call` contract, but it has not been exercised from a
second repository yet. PLAN §9's phase-5 criterion ("reusable workflow callable
from another repo in ≤ 15 lines") therefore remains open; the first repo to
call it is the proof. The self-hosted path (this repo's own PRs) is the one
covered by CI today.
