# Use shadow in another repository

shadow is consumed from this repository; it is not published to npm. The
latest release (`v1.0.1` today) publishes a Linux x64 `shadow-linux-x64`
binary for local use, and the GitHub surface is a reusable workflow. There are
two install paths:

- **GitHub PR reviews** — your repo calls the reusable workflow. Nothing is
  installed: the workflow checks out the shadow source itself and runs it with
  Bun. This is the path most repos want.
- **Local CLI and agent skills** — download the release binary (section 6),
  put `shadow` on `PATH`, and run it in the repo you want to review.

## Quick start: `shadow init`

From the target repository, after installing the CLI (section 6):

```bash
shadow init
gh secret set OPENCODE_API_KEY --repo <owner>/<repo>
git add .review.yml .github/workflows/shadow.yml
```

`shadow init` writes a minimal `.review.yml` and
`.github/workflows/shadow.yml` from checked-in templates and prints the
remaining next steps. It refuses to overwrite existing files without
`--force`; `--dry-run` prints the files without writing them. Use
`--config-only` or `--workflow-only` to generate one file. It never calls
GitHub or reads a token — run the printed `gh secret set` and `gh label
create` commands yourself.

The rest of sections 1–3 describes the generated files and the manual path.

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

`shadow init` writes this file; to create it by hand:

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
  The `pull_request` trigger includes `ready_for_review`, so marking a draft
  ready starts a review automatically.
- **Pin a ref.** `@v1` is the moving major tag: it currently resolves to
  `v1.0.1` and is what `.github/workflows/review.yml` and `docs/GITHUB_APP.md`
  advertise. The call resolves your ref to a commit per run: the workflow
  checks out shadow with `job.workflow_repository` at `job.workflow_sha` and
  logs `resolved shadow source: Goutam-11/shadow@<sha>`. The caller's PR ref or
  default branch never selects shadow's source, so the source is the pinned
  workflow's commit, not something in your repo. Pin `v1.0.1` or a commit SHA
  if you want an exact, immutable ref; with `@v1`, a later tag move changes the
  source on the next run.

`secrets: inherit` forwards `OPENCODE_API_KEY`, `SHADOW_APP_ID` and
`SHADOW_APP_PRIVATE_KEY` when the caller defines them. Explicitly passing only
the model key also works and is stricter:

```yaml
    secrets:
      OPENCODE_API_KEY: ${{ secrets.OPENCODE_API_KEY }}
```

## 3. Optional: `.review.yml`

The caller works with no config. `shadow init` writes a minimal `.review.yml`,
and every key is optional. The full reference — including `review.paths`,
`tools.testCommand`, `budget.contextTokens`, `review.allowEnv`, the complete
`tools` list and active `feedback` entries — is
[`docs/.review.example.yml`](.review.example.yml). Copy it to `.review.yml`
and delete what you do not need.

A minimal starting config equivalent to `shadow init`:

```yaml
version: 1
model: deepseek-v4.1-flash
review:
  skipDrafts: true
  allowEnv: false
  context: off
  verify: off
tools:
  tests: off
budget:
  maxRequestsPerHour: 40
  maxInlineComments: 5
feedback: []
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

### Test execution: precedence

Test execution is **off by default** (`tools.tests: off`). The reusable
workflow does not set `SHADOW_TESTS`; opt in in your `.review.yml`:

| Setting | Effect |
| --- | --- |
| `tools.tests: off` (default) | no test run; the walkthrough notes `tests: skipped — disabled by tools.tests` |
| `tools.tests: auto` | run `bun test` when `package.json` exists, `pytest -q` for a Python manifest; skips with a note when no manifest or runner is found |
| `tools.testCommand: <command>` | run your own command instead of detection |
| `SHADOW_TESTS` in the environment | explicit override (`auto`, `off`, or `on`) for a local or custom run; the reusable workflow leaves it unset |

Precedence is: an explicitly set `SHADOW_TESTS` environment variable overrides
`.review.yml`. In the reusable workflow the variable is unset, so
`.review.yml` wins and `tools.tests: off` means off. shadow's own
`.review.yml` opts in with `tools.tests: auto`. Tests run last in the target
checkout with a five-minute cap; a failing suite is evidence in the walkthrough,
not a failed review. Auto detection runs `bun test` for any `package.json`, so
an npm/pnpm/yarn project whose test runner differs should set
`tools.testCommand`.

### Tool installs and target dependencies

The workflow installs pinned tools into `$RUNNER_TEMP` and puts them on `PATH`
before shadow runs: ruff 0.17.6, mypy 2.4.1, semgrep 1.188.0, gitleaks 8.30.1,
osv-scanner 2.7.1, eslint 10.16.0, biome 2.6.10 and typescript 5.9.3. The
target repo's own dependencies do not replace those pins.

`tsc` resolves in this order: a `SHADOW_TSC` environment path, then the target
checkout's `node_modules/.bin/tsc`, then `tsc` on `PATH`. The workflow sets
`SHADOW_TSC` to the pinned `typescript@5.9.3` binary, so an npm/pnpm/yarn
TypeScript target gets a real `tsc` run even without its own TypeScript
install. Locally the target's `node_modules/.bin/tsc` is tried first.

Semgrep rules: the workflow uses the target's own `.semgrep.yml`,
`.semgrep.yaml`, `semgrep.yml` or `semgrep.yaml` when one exists. If the
target has none, it copies shadow's `.semgrep.yml` into the target and the
walkthrough's semgrep note says `using shadow's rules (no target config)`.
Target files always win, and Semgrep still runs offline against that local
rule file only. The copied fallback is added to `.git/info/exclude` so it does
not appear as an untracked file in the reviewed diff; the runner labels the
note as shadow's rules only when the local file matches the shadow source.

Tool evidence is capped: 20 accepted findings per tool and 50 overall, with
duplicate rule/path/line matches skipped. The tool note reports
`N over cap` and `N duplicate(s) skipped`; the review and verifier prompts show
at most 50 tool findings (with an omitted-count line), and the walkthrough
lists at most 50 extra findings with an overflow row. A noisy linter therefore
cannot push the walkthrough past GitHub's 65,536-character comment limit;
the report and check annotations still carry the accepted findings. A hard
60,000-character backstop covers the rest of the comment (large file tables,
assessments, risks and warnings) and truncates with `walkthrough truncated; N
findings on the check`. The total cap is consumed in the fixed runner order
`tsc` → `eslint` → `biome` → `ruff` → `mypy` → `semgrep` → `gitleaks` → `osv`;
once 50 findings are accepted, a later tool's in-range matches are reported as
`N over cap` in its note.

The workflow installs target dependencies from the first lockfile it finds at
the repository root, in this order:

| Lockfile | Command | Requirement |
| --- | --- | --- |
| `bun.lock`, `bun.lockb` | `bun install --frozen-lockfile` | Bun (installed by the workflow) |
| `package-lock.json` | `npm ci --no-audit --no-fund` | npm (on the Ubuntu runner) |
| `pnpm-lock.yaml` | `pnpm install --frozen-lockfile` | pnpm on `PATH`; not installed by the workflow |
| `yarn.lock` | `yarn install --frozen-lockfile` (Yarn 1) or `--immutable` (Yarn 2+) | Yarn on `PATH`; not installed by the workflow |

If `package.json` has none of those lockfiles, or the matching package manager
is not on the runner, the install step emits a GitHub Actions warning and the
review continues without target dependencies. This is not silent: the warning
is in the job log, and `tsc` still runs from the pinned tool path though module
resolution can fail. The walkthrough's tool notes then show any tool that could
not run.

### Skipping reviews and required checks

shadow can be intentionally skipped in four ways, and every same-repo skip is
visible instead of leaving a required check pending:

- **Draft PR** — with `review.skipDrafts: true` (the default), opening or
  synchronising a draft posts a completed **neutral** `shadow` check titled
  `shadow: skipped` and no walkthrough. Marking the draft ready fires
  `ready_for_review`; the review runs and updates that same check run. Set
  `review.skipDrafts: false` to review drafts as they are pushed.
- **Label** — create the label once with
  `gh label create shadow:skip --repo <owner>/<repo>` (the CLI also prints this
  after `shadow init`). It skips both automatic `pull_request` reviews and all
  `@shadow review|describe|ask` commands. Remove the label and push, or post
  `@shadow review`, to run again.
- **Marker** — `[skip shadow]` anywhere in the PR title or body has the same
  automatic-review effect as the label.
- **Everything skipped by the diff filter** — a PR with no reviewable files
  already posts a successful `shadow: nothing reviewable` check and no comment.

For draft/label/marker skips, the neutral check conclusion (or a `success`
commit status when `checks: write` is unavailable) satisfies a required
`shadow` status check: GitHub treats `success`, `skipped`, and `neutral` as
passing ([required status checks](https://docs.github.com/articles/types-of-required-status-checks)).
The summary names the skip reason, so the bypass is visible in the Checks tab.
The `shadow:skip` label also silences commands without posting a comment or
editing the PR body; a skipped `@shadow review` posts or updates the neutral
`shadow: skipped` check.

**Fork PRs are the exception.** The guard stops them before shadow runs, so no
`shadow` check is posted. If `shadow` is a required check on a protected branch,
a fork PR will wait for an administrator to bypass or satisfy that check; shadow
keeps the fork guard rather than running untrusted PR code.

## 4. What a run looks like

```mermaid
sequenceDiagram
  participant GH as GitHub PR
  participant W as review.yml (your repo)
  participant S as shadow source
  GH->>W: pull_request opened/synchronize/ready_for_review
  W->>W: guard: fork PR? draft? skip marker/label?
  W->>S: checkout shadow at job.workflow_sha (the ref you pinned)
  W->>W: git diff, tools (tsc/eslint/ruff/semgrep/gitleaks/osv)
  W->>S: prompt (diff + tool evidence + optional repo context)
  S-->>W: validated findings
  W->>GH: walkthrough comment + inline suggestions
  W->>GH: check run `shadow` (fails only on a blocker)
```

- The check is named `shadow` and fails **only** on a `blocker`. A failed
  review is never silent: a failure comment is posted and the check fails.
- An intentional same-repo skip (draft with `skipDrafts`, `[skip shadow]`, or
  `shadow:skip`) posts `shadow: skipped` with conclusion `neutral` and no
  walkthrough. See "Skipping reviews and required checks" above for required
  checks and the fork exception.
- Inline comments are capped at `budget.maxInlineComments` (default 5); the rest
  stay in the collapsed walkthrough but still annotate the check.
- Re-reviews after a push are delta-only: the same comment is edited. A prior
  finding whose anchor line is unchanged stays open and keeps the check
  failing; vanished findings get `fixed in <sha>` only when the delta changed
  that anchor line.
- `@shadow review`, `@shadow describe`, `@shadow ask` work from a PR comment
  when the author is `OWNER`, `MEMBER` or `COLLABORATOR`.

## 5. Limits to know before you wire it up

- **Fork PRs are not reviewed.** The guard job refuses a PR whose head
  repository is not the base repository. That is deliberate (D6): the workflow
  executes the PR's own code for lint and tests, so only same-repo PRs are in
  the trust boundary. The guard runs before `shadow`, so fork PRs do not get a
  `shadow` check; a branch protection rule requiring `shadow` needs an admin
  bypass for fork contributions.
- **The caller's permissions block is the ceiling** — see step 2.
- **Allowance:** `budget.maxRequestsPerHour: 40` is the documented default and
  the guard is still phase-5 work, so today the operator watches the allowance. A
  verified review spends two requests, so `review.verify: candidates` halves the
  number of reviews the allowance supports.
- **Test execution is opt-in and off by default** (`tools.tests` in
  `.review.yml`); the reusable workflow does not set `SHADOW_TESTS`, so a
  consumer's `off` stays off. Enable it with `tools.tests: auto`; set
  `tools.testCommand` when the default `bun test`/`pytest` detection is not
  right. OSV only runs when the workflow installed the pinned binary —
  `review.yml` does, a local machine may not.
- **The workflow installs Bun and npm tooling, not pnpm or Yarn.**
  `pnpm-lock.yaml` and `yarn.lock` targets install only when that manager is
  already on the runner; otherwise the job logs a warning and continues with no
  target dependencies. A `package.json` with none of the five supported
  lockfiles is reported the same way.
- **No sandbox.** Tests and linters run in the runner against the PR's own code.

## 6. Local use in another repo

### Install the release binary

The v1.0.1 release publishes a Linux x64 binary named `shadow-linux-x64`. Other
platforms can build from source below. Download it from the latest release,
make it executable, and put it on `PATH`:

```bash
curl -sSL -o shadow \
  https://github.com/Goutam-11/shadow/releases/latest/download/shadow-linux-x64
chmod +x shadow
mkdir -p "$HOME/.local/bin"
mv shadow "$HOME/.local/bin/shadow"
export PATH="$HOME/.local/bin:$PATH"
shadow --version
```

Pin `releases/download/v1.0.1/shadow-linux-x64` instead of `latest` if you want
an exact binary. From the target repository you can then generate the setup
files and run the CLI:

```bash
shadow init
shadow review              # md, current diff vs origin/main
shadow review --format json
shadow describe            # PR body sections, empty validation table
```

### Run from a shadow checkout

From a shadow checkout:

```bash
bun src/cli.ts init
bun src/cli.ts review
bun src/cli.ts review --format json
bun src/cli.ts describe
bun src/cli.ts skills install      # ~/.agents/skills; --target opencode for .opencode/skills
```

Or build once and call the binary from anywhere:

```bash
bun run build                      # dist/shadow
./dist/shadow --version
./dist/shadow init
```

To install the built binary on `PATH`, copy it to a directory already on
`PATH` (for example, `install -m 755 dist/shadow "$HOME/.local/bin/shadow"`).

`shadow skills install` writes `shadow-review`, `shadow-describe` and
`shadow-pr`; those skills drive the same pipeline, so a local review and a CI
review agree about the same code. The installed skills invoke `shadow`, so
`shadow` must be on `PATH`; `shadow skills install` prints a warning when it
is not. Install the release binary (or put `dist/shadow` on `PATH`) before
using them.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `workflow not found` | wrong ref, or the shadow repo is not public | use `@v1`, `@v1.0.1` or a SHA; the repo is `Goutam-11/shadow` (public) |
| Review job runs but posts nothing | caller's `permissions` block missing or too narrow | move the block onto the calling job, as in step 2 |
| `shadow could not review this PR: model …` + failed check | `OPENCODE_API_KEY` not set in the calling repo, or the model allowance is exhausted | `gh secret set OPENCODE_API_KEY`, or wait for the allowance window |
| `osv: skipped — not installed` | the binary is absent; a local run has no install step | use `review.yml` in CI, or install the pinned `osv-scanner` 2.7.1 |
| `findings must be an array` in the failure comment | model formatting failure, not a code bug | rerun the failed workflow |
| No review on a fork PR | the guard blocks fork PRs | expected; review same-repo PRs only |
| `shadow source is missing at .shadow-src/src/action.ts` and a failed job | an external caller could not resolve/checkout the workflow source; the run step fails closed | do not bypass it; check the `uses:` ref and rerun. Target code is never run with the review token |
| `resolved shadow source: Goutam-11/shadow@<sha>` in the job log | expected | `<sha>` is the called workflow's commit, not the caller's ref; compare it with `git rev-parse 'v1^{}'` for `@v1` |
| warning: `pnpm is not on the runner` or `yarn is not on the runner` | the target lockfile needs a manager the workflow does not install | install that manager in a prior caller step, or use a supported lockfile |
| warning: `package.json has no supported lockfile` | no `bun.lock`, `bun.lockb`, `package-lock.json`, `pnpm-lock.yaml` or `yarn.lock` at the root | add a supported lockfile, or install dependencies in your own workflow step before calling shadow |
| `tsc: skipped — version mismatch` | a `tsc` on `PATH` is not the pinned 5.9.3 | the workflow sets `SHADOW_TSC` to the pinned binary; locally set `SHADOW_TSC` or install typescript 5.9.3 |
| `semgrep: skipped — no local rule config` | no target rule file and shadow's fallback rules were not copied (a local CLI run, or `.shadow-src` is unavailable) | add a target `.semgrep.yml` or run through `review.yml`, which copies shadow's rules when the target has none |
| `shadow: command not found` after `shadow skills install` | the skills invoke `shadow` from `PATH`, but the binary is not installed there | install the release binary in `~/.local/bin` (or put `dist/shadow` on `PATH`); `shadow skills install` warns when it is missing |
| `shadow init` says it refuses to overwrite | `.review.yml` or `.github/workflows/shadow.yml` already exists | re-run with `--force`, or use `--dry-run` to preview without writing |

## What is not verified

The reusable-workflow path has a deterministic contract test
(`test/workflow-contract.test.ts`): it parses both workflow YAMLs and checks
that the source checkout uses `job.workflow_repository`/`job.workflow_sha`, the
run step fails closed instead of executing target code for external callers,
`SHADOW_TESTS` is not set, the pinned `typescript@5.9.3` install is present,
and each supported lockfile selects its package manager. It has still not been
exercised from a second repository: creating and pushing a scratch repo needs
the owner's approval. PLAN §9's phase-5 criterion ("reusable workflow callable
from another repo in ≤ 15 lines") therefore remains open until the first
external caller runs. That run's log should show
`resolved shadow source: Goutam-11/shadow@<sha>` with `<sha>` equal to the
pinned ref's commit (`git rev-parse 'v1^{}'` for `@v1`), and the PR should get
the walkthrough comment and the `shadow` check. The self-hosted path (this
repo's own PRs) remains covered by CI today.
