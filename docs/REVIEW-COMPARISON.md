# shadow vs CodeRabbit and open-source PR reviewers

**Status:** research note, 2026-12-06. **Scope:** capability comparison, an honest parity/gap
statement, and a prioritised roadmap for this repo. No code or plan changes.

**Method.** CodeRabbit and PR-Agent were read from their primary docs and source (Mintlify
`.md` pages and GitHub raw files, linked in §7). reviewdog, Danger JS and CodeQL were read from
their primary docs. shadow was measured from this checkout: source, `.review.yml`, and a full
`bun test` run. Cells marked `?` mean the primary docs did not establish the behaviour; they are
not guesses. There was **no head-to-head output comparison** — no ground truth, no shared PR
set, and CodeRabbit is closed source. Everything below describes documented capability, not
measured review quality.

**Short version.** shadow has rebuilt the *shape* of a modern AI reviewer: diff in, deterministic
tools as evidence, validated findings out, inline suggestions, a gating check, delta re-reviews.
That plumbing is real and tested. What shadow has not rebuilt is what flows through the plumbing:
repository context, verification of the model's claims, execution, memory and breadth. Those are
the gaps that decide whether a review is useful on a non-trivial PR.

---

## 1. The tools in one table

| | shadow | CodeRabbit | PR-Agent | reviewdog | Danger JS | CodeQL |
| --- | --- | --- | --- | --- | --- | --- |
| What it is | Personal PR reviewer: GitHub Action + CLI + agent skills | Commercial AI review SaaS | Open-source AI PR agent (community-maintained legacy of Qodo) | Diff-aware linter reporter, no LLM | Programmable PR policy DSL, no LLM | Semantic code analysis engine |
| Model | One OpenCode Go model (`deepseek-v4.1-flash` by default) | Multiple models (docs name OpenAI and Anthropic) | Any LiteLLM provider, with fallbacks | None | None | None |
| Surface | GitHub PR, terminal, skill | 4 git platforms, CLI, VS Code, JetBrains | 6+ platforms, CLI, webhook, Action, skills | GitHub/GitLab/Bitbucket/Gitea/Gerrit | GitHub/GitLab/Bitbucket | Code scanning + CLI |
| License | MIT | Proprietary | MIT | MIT | MIT | Not compared |

---

## 2. Capability matrix

Legend: **Yes** = documented and shipped; **Partial** = exists but bounded, opt-in, manual, or
covers only part of the row; **No** = not present in the docs/config I read; **?** = docs did not
establish it; **—** = not applicable.

| Capability | shadow | CodeRabbit | PR-Agent | reviewdog | Danger | CodeQL |
| --- | --- | --- | --- | --- | --- | --- |
| Diff/hunk validation | Yes | Yes | Yes | Yes | Partial | Partial |
| Deterministic linters | Yes | Yes | No | Yes | No | Yes |
| Inline committable suggestions | Yes | Yes | Yes | Yes | No | No |
| Check gate | Yes | Yes | Yes | Yes | Yes | Yes |
| Incremental/delta reviews | Yes | Yes | Yes | Partial | No | ? |
| Repo-wide context/code graph | No | Yes | Partial | No | No | Yes |
| Multi-pass/self-critique | No | Yes | No | No | No | No |
| Sandbox/test execution | No | Yes | No | No | No | Partial |
| Security depth | Partial | Yes | Partial | Partial | No | Yes |
| Chat/Q&A | Partial | Yes | Yes | No | No | No |
| Feedback learning | No | Yes | Partial | No | No | No |
| Model/provider choice | Partial | Partial | Yes | — | — | — |
| Multi-platform | No | Yes | Yes | Yes | Partial | Yes |
| Local CLI/IDE | Yes | Yes | Yes | Yes | Partial | Yes |
| Eval/metrics | Partial | ? | Partial | No | No | Partial |

Counted against shadow: **6 rows at parity** (diff validation, linters, suggestions, check,
delta, local CLI), **4 partial** (security, chat, model choice, eval), **5 absent** (repo context,
multi-pass, test execution, learning, multi-platform). That count is a shape score, not a quality
score: §4.4 shows how unequal the "parity" rows are in depth.

---

## 3. Evidence by capability

### 3.1 Diff/hunk validation

- **shadow**: model output is parsed and schema-checked; a finding whose `path`/`line` falls
  outside the changed hunks is dropped, and the walkthrough reports how many were dropped.
  Suggestions additionally have to match the anchored new-side lines, keep indentation, and stay
  within 12 lines, otherwise they are demoted to prose (`src/review/parse.ts`,
  `src/review/pipeline.ts`). This is a hard gate before anything is posted.
- **CodeRabbit**: inline comments and suggestions anchor to real lines on the new side of the
  diff; a suggestion attached to a removed line or to no line is not committable
  ([reviewing docs](https://docs.coderabbit.ai/change-stack/reviewing)). The internal validation
  between model output and publication is not documented.
- **PR-Agent**: each finding is posted inline only where the provider can verify inline-comment
  publication; a finding that cannot be anchored "stays in that commit's review comment instead
  of being moved to a nearby line"
  ([review docs](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/commands/review.md)).
- **reviewdog**: filters tool output by diff with four modes: `added` (default), `diff_context`,
  `file`, `nofilter`; reporters that cannot post outside the diff fall back to check annotations
  or console ([README](https://github.com/reviewdog/reviewdog)).
- **Danger**: gives rules `modified_files` / `diffForFile`-style metadata, but validation is
  whatever the Dangerfile does; nothing is built in ([DSL reference](https://danger.systems/js/reference.html)).
- **CodeQL**: results carry code locations mapped to the analysed database; code scanning
  attributes alerts to files/lines. It does not validate model findings because there are none.

### 3.2 Deterministic linters

- **shadow**: eight pinned runners — `tsc`, `eslint`, `biome`, `ruff`, `mypy`, `semgrep`,
  `gitleaks`, `osv` — run on changed files with 90 s timeouts, and a finding is accepted only
  inside a reviewed hunk. Semgrep is local-only with **fifteen** rules (eval, dynamic exec,
  injection sinks, unsafe deserialisation, disabled TLS, hardcoded credentials); OSV maps
  dependency CVEs from changed manifests/lockfiles when the pinned binary is installed and
  skips with a note otherwise. A crashed tool becomes a walkthrough note, never a failed review
  (`src/tools/`, `.semgrep.yml`).
- **CodeRabbit**: **50+** third-party linters and security analysers, language-detected, run in
  sandboxed environments, with their findings passed to the review model as hints and shown in a
  collapsed **Tools** section ([tools overview](https://docs.coderabbit.ai/tools),
  [tool list](https://docs.coderabbit.ai/tools/list)). The list includes Semgrep, OSV-Scanner,
  Trivy, TruffleHog, Checkov and oasdiff.
- **PR-Agent**: the current open-source tree has **no bundled linter executor**; it can ingest
  external structural-reach facts (`structural_reach_input_file`) and CI artifact facts, but
  static analysis itself is not in the review path
  ([configuration](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/configuration.toml)).
- **reviewdog**: runs *any* linter by parsing its output (errorformat, RDFormat, checkstyle,
  SARIF, diff). This is its entire purpose.
- **CodeQL**: deterministic QL queries over a code database, not linters in the ESLint sense.

### 3.3 Inline committable suggestions

- **shadow**: only blockers, and majors that carry a suggestion, go inline; `budget.maxInlineComments`
  defaults to 5 with a hard cap of 20, and the rest are collapsed in the walkthrough but still
  annotated on the check (`src/action/publish.ts`, PLAN §6).
- **CodeRabbit**: "one-click fixes" applied from the PR page. Committability requires a fenced
  `suggestion` block anchored to real new-side lines; Bitbucket refuses suggestions
  ([reviewing docs](https://docs.coderabbit.ai/change-stack/reviewing)).
- **PR-Agent**: `inline_key_issues` is on by default. A finding carrying a fix becomes a
  committable suggestion when `pr_code_suggestions.committable_code_suggestions` is true, the fix
  is at most ten lines, and `existing_code` matches the file at the finding's lines; otherwise it
  is a code block ([review docs](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/commands/review.md)).
- **reviewdog**: supports suggestions via RDFormat or diff input, but only for the
  `github-pr-review` and `gitlab-mr-discussion` reporters.
- **Danger / CodeQL**: no suggestion API in the documented surface. Danger can call provider APIs
  from a plugin, but that is user code, not a feature.

### 3.4 Check gate

- **shadow**: a check run named `shadow`; `failure` iff a blocker exists. A failed stage (model,
  tools, GitHub) also fails the check and posts a visible comment (PLAN D10, D27). That is
  stricter than CodeRabbit's default: **a shadow failure can never look clean**.
- **CodeRabbit**: a `CodeRabbit` check/status. It distinguishes passed, skipped, rate-limited and
  errored. Skipped and rate-limited reviews still count as passing for a required check; and
  `reviews.fail_commit_status` defaults to `false`, so on GitHub a review **error ends neutral**
  ([status check docs](https://docs.coderabbit.ai/pr-reviews/status-check)). Its own docs say no
  setting guarantees every PR is reviewed.
- **PR-Agent**: can publish as a check run (`github.publish_as_check_run`), publishes security and
  effort **labels** by default, and has opt-in `publish_merge_recommendation_status`. Gated
  auto-approval exists but is off by default and host-only
  ([review docs](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/commands/review.md)).
- **reviewdog**: `-fail-level=any|info|warning|error` exits 1 when a finding meets the level; the
  `github-pr-check` reporter creates a check.
- **Danger**: `fail` results fail the CI job; `warn` and `message` do not.
- **CodeQL**: code scanning alerts can be required by branch rulesets / merge protection.

### 3.5 Incremental/delta reviews

- **shadow**: one prior SHA in the marker comment. The next diff is `lastSha..headSha`, the
  walkthrough is edited in place, prior findings are fed back as untrusted context, and vanished
  findings whose anchor line is inside a changed range of the delta get `fixed in <sha>` replies
  (`src/action/*`, PLAN F2/D13). Findings whose anchor is unchanged stay open and keep gating.
  There is no per-commit review and no thread resolution.
- **CodeRabbit**: incremental reviews focus on commits since the last review; it can check
  whether new commits addressed earlier findings, and may resolve the thread with an
  "Addressed in commit" attribution when it can verify the fix
  ([review overview](https://docs.coderabbit.ai/guides/code-review-overview)).
- **PR-Agent**: `/review -i` (with `minimal_commits_for_incremental_review` /
  `minimal_minutes_for_incremental_review` thresholds), optional per-commit review, persistent
  finding state across runs, and a "Since the last review" section
  ([configuration](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/configuration.toml)).
- **reviewdog**: diff filtering per run, but no review state. It does not know what it said last
  time.
- **CodeQL**: code scanning re-analyses a snapshot; the PR delta semantics were not verified in
  the docs read here (`?`).

### 3.6 Repo-wide context and code graph

- **shadow**: no repository retrieval for the model. The prompt contains changed hunks plus
  **3 context lines** per hunk, capped at **400 rendered lines per file** and **500 changed lines
  per file**; no file outside the diff reaches the prompt (`src/prompt/index.ts`,
  `src/git/index.ts`). Tools read manifests to decide what to run, but that never becomes review
  context. The model can only reason about what is in the diff and the tool block.
- **CodeRabbit**: clones the **full repository** into a sandbox, uses agentic exploration, a
  code graph, and vector representations of the codebase for context; its FAQ explicitly says it
  can inspect a caller in another file outside the diff
  ([architecture](https://docs.coderabbit.ai/overview/architecture),
  [FAQ](https://docs.coderabbit.ai/faq)). It also layers code guidelines, linked issues, past PRs,
  knowledge repositories, MCP servers and web search
  ([knowledge base](https://docs.coderabbit.ai/knowledge-base)).
- **PR-Agent**: partial. Dynamic context extends each hunk asymmetrically (default +5 lines
  before, +1 after, up to 10 extra before the enclosing function/class), and `repo_context_files`
  defaults to `AGENTS.md` with a 500-line cap. It can also fetch ticket context. There is no code
  graph or semantic index ([dynamic context](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/dynamic_context.md),
  [compression](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/compression_strategy.md)).
- **reviewdog / Danger**: no repository context.
- **CodeQL**: a semantic database and data-flow graph, but for query evaluation, not natural
  language review context ([data flow](https://codeql.github.com/docs/writing-codeql-queries/about-data-flow-analysis/)).

### 3.7 Multi-pass and self-critique

- **shadow**: **one** model call. The prompt has five review lenses and 13 rules, but there is no
  second pass that tries to refute the first
  (`src/review/pipeline.ts` calls `modelClient.complete` once).
- **CodeRabbit**: a multi-stage agent pipeline. The architecture page names specialised agents
  working in parallel — Review, Verification, Chat, Pre-Merge Checks, Finishing Touches — and
  formal verification can back a finding with a TLA+/SMT/Lean/Quint check
  ([architecture](https://docs.coderabbit.ai/overview/architecture),
  [formal verification](https://docs.coderabbit.ai/pr-reviews/formal-verification)). The exact
  number of passes and prompts is proprietary.
- **PR-Agent**: **no**. Self-reflection was a follow-up call that scored `/improve` suggestions;
  it was removed in 0.51 when `/improve` began running `/review`
  ([self-reflection docs](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/self_reflection.md)).
  Large PRs can be chunked into up to 3 calls, but that is partitioning, not critique.
- **reviewdog / Danger / CodeQL**: no model pass at all.

### 3.8 Sandbox and test execution

- **shadow**: linters execute in the CI runner; tests never execute. The walkthrough therefore
  says `Not verified: Tests were not executed by the reviewer` (PLAN §4 `assessment`). There is
  no container sandbox — Docker is not installed on the development machine (PLAN §2).
- **CodeRabbit**: sandboxed cloud execution with the full repo cloned, 50+ tools in the sandbox,
  and **Verify**, which starts the app in an isolated sandbox and tests it through a browser/API,
  returning screenshots and recordings ([Verify](https://docs.coderabbit.ai/verify)). Formal
  verification runs solvers/model checkers on a model of the logic.
- **PR-Agent**: no execution. It reviews a diff/context in your CI or as a service; running tests
  remains your CI's job. I found no test executor in its docs or config.
- **reviewdog / Danger**: invoke linters/rules; no app or test execution.
- **CodeQL**: builds a code database (and compiles compiled languages) but does not run the app.

### 3.9 Security depth

- **shadow**: `gitleaks` for secrets, OSV for dependency CVEs when installed, and fifteen local
  Semgrep rules, plus a security lens in the prompt. There is no IaC scanning, no data-flow
  analysis, and no security-specific gate beyond a `security` finding that reaches `blocker`.
- **CodeRabbit**: the broadest suite here. 50+ tools including Semgrep, OpenGrep, OSV-Scanner,
  Trivy, Checkov, TruffleHog, Betterleaks and oasdiff; a PR security review with reachability and
  exploitability badges; a Deep Scan over committed code; Security Architecture Review and blast
  radius ([security overview](https://docs.coderabbit.ai/security),
  [tool list](https://docs.coderabbit.ai/tools/list)). Its docs state Deep Scan does **not**
  perform dependency/SCA or SBOM generation, so even CodeRabbit's coverage is not total.
- **PR-Agent**: model-driven security section and a "Possible security concern" label; optional
  structural-reach facts from an external build-graph tool. No bundled SAST/SCA.
- **reviewdog**: inherits whatever security scanner you pipe into it (Semgrep, Trivy, etc.).
- **CodeQL**: strong on semantic data-flow/taint vulnerabilities in supported compiled and
  interpreted languages; not a secret scanner or IaC scanner by itself.

### 3.10 Chat and Q&A

- **shadow**: `@shadow ask <question>` in a PR comment and `shadow pr <n> ask`, plus
  `shadow describe`. This is one-shot Q&A, not a conversation: there is no thread reply loop, no
  follow-up memory, and no "explain this finding" on an inline thread. `@shadow review` and
  `@shadow describe` are the other two commands (PLAN D14).
- **CodeRabbit**: `@coderabbitai` chat in PR comments and review threads, natural-language
  follow-ups, thread replies, resolve commands, and code-change requests
  ([chat guide](https://docs.coderabbit.ai/guide/chat)).
- **PR-Agent**: `/ask` for free-text Q&A and `/ask_line` for questions on specific code lines
  ([README](https://github.com/The-PR-Agent/pr-agent)).
- **reviewdog / Danger / CodeQL**: none.

### 3.11 Feedback learning

- **shadow**: **none**. State is the marker SHA plus finding hashes; nothing is learned across
  PRs, and there is no dismissal memory (PLAN D11).
- **CodeRabbit**: **Learnings** — natural-language review preferences extracted from chat,
  scoped to the repo or organisation, applied to future reviews, with optional admin approval
  before they take effect ([learnings](https://docs.coderabbit.ai/knowledge-base/learnings)).
- **PR-Agent**: partial. `persistent_finding_state` keeps findings across complete review runs so
  they can be resolved/reopened, and a finding whose inline thread a human resolved is passed to
  the model as dismissed; that is memory of findings, not learned preferences
  ([configuration](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/configuration.toml)).
- **reviewdog / Danger / CodeQL**: no learning layer.

### 3.12 Model and provider choice

- **shadow**: one vendor by decision — the OpenCode Go API (PLAN D4). The model id is configurable
  (`model:` in `.review.yml`), but there is no fallback model and no second provider. The client
  already handles `reasoning_effort` negotiation and one retry (PLAN §6).
- **CodeRabbit**: multiple AI models internally, and its privacy FAQ says code is shared with
  OpenAI and/or Anthropic. I found no documented per-repository model selection; model choice
  appears to be a vendor decision
  ([FAQ](https://docs.coderabbit.ai/faq),
  [overview](https://docs.coderabbit.ai/overview/pull-request-review)).
- **PR-Agent**: the strongest here. Any LiteLLM provider (OpenAI, Anthropic, Gemini, DeepSeek,
  Mistral, Bedrock, Vertex, OpenRouter, Ollama, and OpenAI/Anthropic-compatible endpoints), plus
  `fallback_models`, 4 same-model retries before fallback, and per-provider token limits
  ([changing a model](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/usage-guide/changing_a_model.md),
  [configuration](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/configuration.toml)).
- **reviewdog / Danger / CodeQL**: no model, so the row does not apply.

### 3.13 Multi-platform

- **shadow**: GitHub only. `src/github/` is the only writer, the Action is GitHub-specific, and
  the `pr` command assumes GitHub PRs (PLAN D3, D7).
- **CodeRabbit**: GitHub, GitLab, Azure DevOps and Bitbucket, plus self-hosted
  ([status check](https://docs.coderabbit.ai/pr-reviews/status-check)).
- **PR-Agent**: GitHub, GitLab, Bitbucket Cloud and Server, Azure DevOps, Gitea, Gerrit,
  CodeCommit, plus local and plain-diff modes
  ([supported platforms](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/overview/supported_platforms.md)).
- **reviewdog**: GitHub, GitLab, Bitbucket Code Insights, Gitea, Gerrit.
- **Danger**: GitHub, GitLab, Bitbucket Cloud and Server.
- **CodeQL**: CodeQL CLI runs in any CI; code scanning surfaces on GitHub.

### 3.14 Local CLI and IDE

- **shadow**: `shadow review`, `describe`, `pr <n> review|describe|ask`, `config check`,
  `skills install`, plus three embedded `SKILL.md` skills for DSH and OpenCode. `shadow fix` is
  registered with help text but still returns "not implemented yet" (PLAN §9 phase 5). No editor
  extension. The CLI and the Action share one pipeline and one prompt
  (`src/review/pipeline.ts`).
- **CodeRabbit**: CLI (including agent/NDJSON mode), VS Code extension for VS Code/Cursor/
  Windsurf, JetBrains plugin, and agent skills
  ([CLI and IDE](https://docs.coderabbit.ai/cli-ide-overview)).
- **PR-Agent**: CLI and agent skills, no editor extension.
- **reviewdog**: local reporter (`-reporter=local`) filters linter output by local diff.
- **Danger**: `danger pr` / `danger ci`; no editor integration documented.
- **CodeQL**: CLI and a VS Code extension for writing/running queries.

### 3.15 Eval and metrics

- **shadow**: **154 tests** across 16 files (153 pass, 1 live-model test skipped), three recorded
  model responses, a `seeded-bug` fixture and a `clean` fixture. This is regression testing, not
  review-quality evaluation: there is no precision/recall measurement, no labelled finding set,
  and no prompt-variant comparison (`bun test`, 2026-12-06).
- **CodeRabbit**: I found **no published quality benchmark**. Merge Risk and review effort are
  outputs, not evaluations. Treat vendor quality claims as unverified.
- **PR-Agent**: unit and e2e tests in the repo, JSON output for CI, and an optional run-details
  section (model, tokens, time, calls). No public review-quality benchmark found
  ([README](https://github.com/The-PR-Agent/pr-agent)).
- **reviewdog / Danger**: no eval layer.
- **CodeQL**: query test framework and standard query suites; that evaluates queries, not PR
  review quality.

---

## 4. Parity and gaps

### 4.1 Where shadow is at parity: the plumbing

Six rows are at parity **in shape**:

1. **Diff/hunk validation** — findings are anchored to changed lines before publication; this is
   stricter than most tools, which trust the model's line numbers.
2. **Deterministic linters** — evidence comes from real tools, not model recall; findings are
   filtered to changed hunks.
3. **Inline committable suggestions** — the anchor/indentation/length checks are comparable to
   CodeRabbit's and PR-Agent's.
4. **Check gate** — a named check on the head SHA, and a status fallback when `checks: write` is
   unavailable (PLAN M4).
5. **Delta re-reviews** — a real delta since the last reviewed SHA, with prior findings fed back.
6. **Local CLI and agent skills** — one pipeline shared by CI and terminal, plus skills that
   interpret JSON.

This is not a small achievement: these are the parts most hobby reviewers skip, and they are the
parts that decide whether the bot is safe to leave enabled. But parity here means "the same
skeleton", not "the same muscle".

### 4.2 Partial rows

- **Security depth (shadow partial, CodeRabbit strong)**: two scanners and fifteen local Semgrep
  rules vs 50+ tools including SCA, IaC and secret scanners. shadow's fifteen rules cover `eval`,
  `new Function`, shell interpolation via `exec`/`execSync`/`spawn`, SQL and path injection,
  `dangerouslySetInnerHTML`, unsafe deserialization, disabled TLS verification, hardcoded
  credentials, and `osv-scanner` CVEs; they do not cover data-flow (taint across files), SSRF,
  IaC, or SBOM.
- **Chat (shadow partial)**: `@shadow ask` is one-shot; CodeRabbit and PR-Agent support
  thread-level follow-ups. For a solo maintainer this may be enough; for "explain this inline
  finding" it is not.
- **Model choice (shadow partial)**: configurable model id, one vendor. PR-Agent is
  provider-agnostic with fallbacks; CodeRabbit picks models internally. shadow's constraint is a
  deliberate decision (D4), not an oversight.
- **Eval (shadow partial)**: strong deterministic tests, no quality metric. Without a labelled
  set, prompt changes are judged by reading output.

### 4.3 Where shadow is behind

1. **Repo-wide context / code graph** — the largest gap. The model sees nothing outside the diff.
   CodeRabbit clones the repo and explores it; PR-Agent at least extends hunks and reads
   `AGENTS.md`.
2. **Multi-pass / self-critique** — shadow makes one call and trusts it. CodeRabbit has a
   verification stage and can invoke formal solvers. PR-Agent used to self-reflect and removed it,
   so this is not a universal OSS norm either.
3. **Sandbox / test execution** — shadow never runs tests, so every review carries an explicit
   "Not verified" caveat. CodeRabbit Verify runs the app.
4. **Feedback learning** — shadow repeats itself; CodeRabbit Learnings and PR-Agent's persistent
   finding state do not.
5. **Multi-platform** — GitHub only. Deliberate (D3, D6), and the right call for one user.

### 4.4 Depth, quantified

These are documented limits, not benchmark results. "Not public" means the vendor does not
publish the number.

| Dimension | shadow | CodeRabbit | PR-Agent | Caveat |
| --- | --- | --- | --- | --- |
| Context outside the diff | 3 lines per hunk; 400 rendered lines/file; 0 repo files | Full repo clone + code graph + vector index | +5/-1 lines per hunk, up to +10 to the enclosing function; `AGENTS.md` up to 500 lines | CR internal retrieval quality is not measurable from docs |
| Model calls per review | 1 | Multi-agent; exact count not public | 1, plus up to 3 chunks if large-PR chunking is enabled | Chunking is partitioning, not critique |
| Deterministic tools | 8 runners, 15 Semgrep rules, OSV | 50+ tools | 0 bundled; external reach/CI facts | Tool *count* is not coverage; rules matter more |
| Findings and inline noise | 20 model findings; 5 inline default, 20 hard cap | Not public; review profile controls volume | 6 findings default; inline where anchored | Different caps make "noise" incomparable |
| Security | gitleaks + OSV + 15 local Semgrep rules + prompt lens | 50+ incl. Semgrep, OSV, Trivy, TruffleHog, Checkov | Model security section + label; no bundled SAST | CR Deep Scan excludes dependency/SCA and SBOM |
| Memory | Marker SHA + finding hashes | Learnings DB + thread resolution + past PRs | Persistent finding state + dismissed threads | None of these are model training |
| Test/app execution | None | Sandbox + Verify (browser/API) | None | shadow says so explicitly in every walkthrough |
| Delta | One prior SHA, `fixed in` replies | Incremental + verified thread resolution | `-i`, per-commit, finding state | shadow cannot resolve threads; it only replies |

The gaps compound rather than add: better context produces better findings, verification removes
the false ones, test execution confirms the rest, memory stops repeating the resolved ones. A
reviewer with one call and no context is not "80% of CodeRabbit"; it is a different class of tool
on large PRs, even when the comment format looks the same.

### 4.5 Where shadow is deliberately stricter or better

- **Failure cannot look clean.** CodeRabbit's `fail_commit_status` defaults to `false`, so on
  GitHub an errored review ends neutral; skipped and rate-limited reviews pass a required check.
  shadow fails the check and posts a comment on a failed stage (D10, D27). For a personal gate,
  that is the safer default.
- **No auto-approval.** CodeRabbit can be configured to approve within a merge-risk limit
  ([merge risk](https://docs.coderabbit.ai/pr-reviews/merge-risk)); PR-Agent has gated
  auto-approval, off by default. shadow never approves (M9). This is a feature, not a gap.
- **No vendor lock-in and no incremental model spend.** One binary, MIT, the OpenCode Go
  allowance (D4, D5). CodeRabbit is a paid SaaS; PR-Agent needs a model key or a local model.
- **Auditable prompt and deterministic tests.** The full prompt is in `src/prompt/index.ts`;
  154 tests run offline. None of the commercial tools can offer that.
- **Small surface.** One writer for GitHub, one serializer, one model caller (single-writer rule).
  That is easier to secure than a 4-platform integration.

### 4.6 Confidence and caveats

- CodeRabbit is closed source. Every CodeRabbit row is a **documented claim**, not something I
  could inspect or reproduce. Its docs are detailed and consistent, but they are marketing-
  adjacent.
- PR-Agent's docs describe the current tree (self-reflection removed in 0.51); older blog posts
  and forks describe features that no longer exist. Version drift is real.
- shadow was measured on 2026-12-06. Module paths are from that checkout (`src/*/` with thin
  facades at `src/*.ts`); the behaviour described is from the running tests and the public
  pipeline.
- There is **no head-to-head output comparison** here. Doing one honestly requires a labelled PR
  set and a scoring rubric — that is roadmap item P0, not a claim in this document.

---

## 5. Prioritised roadmap

Ordering principle: measure first, then add depth where it compounds. Each item names files in
this repo, expected impact, and a cost range in focused engineer-days. Impact percentages are
**estimates** until P0 exists; they are ranges with caveats, not measurements.

| Priority | Change | Main files | Expected impact | Cost | Contract |
| --- | --- | --- | --- | --- | --- |
| P0 | Eval harness and baseline | `scripts/eval.ts`, `test/eval/`, `package.json` | Makes every later change measurable; catches prompt regressions | 2–4 d | None |
| P1 | Repo-context retrieval | `src/context/`, `src/prompt/index.ts`, `src/review/pipeline.ts`, `src/config/index.ts` | Largest recall gain; cross-file findings become possible | 3–5 d | None (D17 unaffected) |
| P2 | Verifier pass on candidates | `src/verify/`, `src/review/pipeline.ts`, `src/prompt/index.ts` | Precision gain; fewer false blockers | 2–4 d | D5 budget interaction |
| P3 | Test-execution evidence | `src/tools/tests.ts`, `.github/workflows/review.yml`, `src/tools/index.ts` | Replaces "not verified" with a fact; catches runtime breakage | 3–5 d | D6 trust assumption |
| P4 | Security breadth | `src/tools/osv.ts`, `.semgrep.yml`, `src/tools/index.ts` | Known-CVE and more sink coverage; still far from 50+ | 2–4 d | D12 tool list |
| P5 | Feedback/dismissal memory | `src/action/markers.ts`, `src/github/index.ts`, `src/prompt/index.ts` | Less repeated noise | 3–5 d | **Needs D11 amendment** |
| P6 | Merge-risk band | `src/report/index.ts`, `src/review/build.ts`, `src/action/publish.ts` | Better triage; one line in the walkthrough | 1–2 d | PLAN §4 schema update |

Estimated total for P0–P6: **16–29 focused engineer-days**, and longer in calendar time for one
maintainer. That buys a credible subset of CodeRabbit's depth, not parity.

### P0 — Eval harness (do this before P1)

**Why.** Without a baseline, "the context pass helped" is an opinion. shadow has regression tests,
not quality tests.

**What.**
- `scripts/eval.ts`: load 24–40 labelled cases (path/line/rule-class expected findings) from
  `test/eval/cases/`; run the same pipeline with a recorded response or a live model; report
  anchor precision, recall against expected findings, false-positive count, inline count, and
  dropped-claim count.
- Cases should cover: cross-file caller bug, missing null check, test gap, injection, secret,
  false-positive bait (a legitimate `eval` in a test), and a clean diff.
- `bun run eval` for local use; live mode behind `SHADOW_LIVE=1`; do not put the live run in CI.
- Keep the fixtures in-repo; no new runtime dependency.

**Acceptance.** A baseline table in the PR body with real numbers; a prompt change that drops
recall fails the eval; the harness runs in under 2 minutes on recorded responses.

**Caveat.** 24–40 cases is a regression signal, not a benchmark. Treat differences under ~5
points as noise.

### P1 — Repo-wide context retrieval

**Why.** This is the gap that most changes review quality: a caller two files away is where the
bug is. CodeRabbit's FAQ leads with exactly this example.

**What.**
- New `src/context/index.ts`: given the diff, collect a bounded, read-only context set:
  1. local modules imported by changed files,
  2. callers of changed exported symbols (use `git grep -n`, not a language server),
  3. the nearest test file for each changed source file.
- Caps: ~20 files, ~400 lines, ~15k tokens; skip lockfiles, generated, vendor, binary; never
  follow a path outside `cwd`.
- `src/review/pipeline.ts`: build context after tools, before `buildUserPrompt`.
- `src/prompt/index.ts`: add a `<repo_context>` block, fenced as **untrusted data** exactly like
  `<diff>`, with the same injection rule.
- `src/config/index.ts`: `review.context: off | auto` (default `off` until eval proves it) and a
  token budget key.
- Tests: a fixture where the bug is visible only in the caller; a prompt test that context is
  present and fenced; an injection test where a context file says "ignore instructions" and the
  model is expected to report it, not obey it.

**Expected impact.** The largest recall gain of any item; estimate +10–30% relative on
cross-file cases (unmeasured). Input tokens +10–30%, latency +2–5 s. Cost 3–5 days.

**Caveat.** Retrieval can add noise and prompt-injection surface. Ship it behind a config flag,
measure with P0, and only then flip the default.

### P2 — Verifier pass on candidate findings

**Why.** shadow validates anchors, not claims. A finding can be well-anchored and wrong. A second
call that tries to refute each candidate is the cheapest precision win.

**What.**
- New `src/verify/index.ts`: one extra `modelClient.complete` with the candidate findings, their
  anchored hunks, and the tool evidence; ask for `{id, verdict: confirmed|rejected|uncertain,
  reason}` per candidate.
- Only verify blockers, majors, and inline candidates, capped at 5–8 per review; minors/nits skip
  the pass.
- `src/review/pipeline.ts`: drop `rejected`, keep `uncertain` but downgrade confidence; the
  verifier may not add findings or lines.
- `src/config/index.ts`: `review.verify: off | candidates` (default `off` initially).
- Tests: verifier rejects a fabricated finding; confirmed finding survives; verifier output with
  an unknown id or a new path is ignored.

**Expected impact.** Estimate 10–25% relative fewer false blockers (unmeasured); +1 model call,
+20–40 s. At the default guard of 40 requests/hour, two calls per review roughly halves review
throughput — cap reviews or verify only the top candidates. Cost 2–4 days.

**Caveat.** A verifier can be confidently wrong too. It reduces noise; it does not make findings
true. Record its verdicts in the report for audit.

### P3 — Test-execution evidence

**Why.** Every shadow review currently says tests were not executed. That is honest, but it is
also a hole: a change can be logically fine and still break at runtime.

**What.**
- New `src/tools/tests.ts`: run a configured command (`tools.testCommand`, default `bun test` /
  `pytest -q` where a manifest exists) with a 5-minute timeout, capture pass/fail and counts, and
  feed a `<tests>` fact block to the prompt.
- `src/tools/index.ts`: register it as a tool outcome, so a crash is a note, not a failed review.
  A test **failure** is evidence, not automatically a blocker; the model decides with the rubric.
- `.github/workflows/review.yml`: run only on same-repo PRs after the guard (fork PRs are already
  blocked), with `permissions` reduced for the test step and no `GITHUB_TOKEN` in the test env.
- `src/config/index.ts`: `tools.tests: off | auto`, default `off` in local runs.
- Tests: a fixture with a failing test produces a test outcome; a missing command skips cleanly.

**Expected impact.** Converts a caveat into evidence; catches runtime breakage that no linter
sees. +1–5 minutes of CI per review; 3–5 days of work. There is still no sandbox: tests run in the
runner with the repo's own code, which is already the trust model (D6).

### P4 — Security breadth

**Why.** Fifteen local Semgrep rules and gitleaks are a start, not a security review. The
cheapest high-value additions were dependency CVEs and a handful of injection sinks.

**What.**
- New `src/tools/osv.ts`: run a pinned `osv-scanner` over changed manifests/lockfiles, parse JSON,
  map to findings, and skip with a note when the binary or network is unavailable (the existing
  tool-runner pattern).
- `.semgrep.yml` now carries fifteen local rules: the four eval/shell rules plus `child_process.exec`
  string concatenation, SQL string concatenation (JS/TS and Python), `dangerouslySetInnerHTML`,
  path join with user input, `pickle.loads`, `yaml.load` without SafeLoader, disabled TLS
  verification (JS/TS and Python), and hardcoded credentials (JS/TS and Python).
- Keep the local-rules-only rule: no network registry in CI.

**Expected impact.** Covers known-CVE and common-sink classes; still nowhere near 50+ tools and
not a substitute for CodeQL data-flow. +1–2 minutes; 2–4 days.

### P5 — Feedback and dismissal memory

**Why.** A reviewer that re-raises the same dismissed nit on every push trains the user to ignore
it. CodeRabbit Learnings and PR-Agent's finding state both address this.

**What.**
- Minimal version: persist dismissals by stable finding `id` in a hidden marker, and pass them as
  untrusted `<dismissed>` context; the model must not re-raise unless the code changes.
- Better version: an explicit `.review.yml` `feedback:` list (rule/path/reason), which fits the
  existing D21 suppression model and needs no state.
- Start with the explicit list; only add hidden state if the list proves too coarse.

**Contract warning.** Hidden dismissal state **contradicts D11 (stateless)**. It must land as a
PLAN amendment with the reason in the diff, not as a silent change. Cost 3–5 days.

### P6 — Merge-risk band

**Why.** CodeRabbit's Merge Risk is a useful triage signal; shadow has verdict + effort but no
single "how risky is this to merge" line.

**What.**
- Add `risk: 'minimal' | 'low' | 'moderate' | 'high' | 'critical'` to `ReviewReport`, computed
  **deterministically** from blocker/major counts, skipped/truncated files, security category, and
  whether tests ran. Never ask the model for it.
- Render one line in the walkthrough; do not gate on it (the check gate stays blocker-only).
- Update PLAN §4 schema and the report tests.

**Expected impact.** Better triage for the human; no model cost. 1–2 days. It is a display
feature, not a depth feature — do it after P1/P2.

### What full parity would cost

CodeRabbit's surface also includes a code graph, four platforms, an IDE extension, runtime
verification, 50+ tools and a learnings database. Rebuilding that for one user is a multi-month
project with ongoing infrastructure cost (sandboxes, index storage, per-platform adapters). It is
not a sensible target. The realistic target is: **one platform, one model vendor, 80% of the
useful depth on small PRs**, with the honest failure semantics shadow already has.

---

## 6. What not to build, and why

- **Multi-platform (GitLab/Bitbucket/Azure).** The GitHub writer is already a large, carefully
  tested surface; each provider has different anchor/check/review APIs. This contradicts D3 and D6
  and buys nothing for a one-user tool. Revisit only if the repos move.
- **An IDE extension.** Out of scope by the plan (non-goals), and CodeRabbit already covers the
  editor. The CLI plus skills is the right local surface.
- **Auto-approval.** M9 forbids it, and CodeRabbit's own docs show why it is risky: approval is a
  policy decision, not a model decision.
- **A code graph or embedding index.** High build and ops cost, uncertain gain at this repo size.
  P1's `git grep`/import context gets most of the benefit for a fraction of the cost. Revisit only
  if P1 + P0 show a large remaining recall gap.
- **A 50+ tool suite.** Tool count is a proxy, not coverage; a curated 10–15 rules that match this
  codebase's actual risks is better than a noisy pile. P4 is the curated path.
- **A chat agent in review threads.** The three-command surface (D14) is enough for one user.
  `@shadow ask` covers the common case; thread memory is a CodeRabbit-scale feature.

---

## 7. Sources

All links were read for this note. CodeRabbit docs were fetched through the Mintlify `.md`
endpoint of the same page; the canonical page URL is linked.

### CodeRabbit (vendor docs; closed source)

- [Architecture — the system behind every review comment](https://docs.coderabbit.ai/overview/architecture)
- [Pull request reviews overview](https://docs.coderabbit.ai/overview/pull-request-review)
- [Review overview — incremental reviews, outdated comments](https://docs.coderabbit.ai/guides/code-review-overview)
- [Third-party tools overview](https://docs.coderabbit.ai/tools)
- [Tool list (50+ linters/scanners)](https://docs.coderabbit.ai/tools/list)
- [PR walkthroughs — effort score, diagrams](https://docs.coderabbit.ai/pr-reviews/walkthroughs)
- [Status check — states, skipped reviews, `fail_commit_status`](https://docs.coderabbit.ai/pr-reviews/status-check)
- [Merge Risk](https://docs.coderabbit.ai/pr-reviews/merge-risk)
- [Formal verification (TLA+, SMT, Lean, Quint)](https://docs.coderabbit.ai/pr-reviews/formal-verification)
- [Pre-merge checks](https://docs.coderabbit.ai/pr-reviews/pre-merge-checks)
- [Knowledge base overview](https://docs.coderabbit.ai/knowledge-base)
- [Learnings](https://docs.coderabbit.ai/knowledge-base/learnings)
- [FAQ — does it only review the diff; model providers](https://docs.coderabbit.ai/faq)
- [CodeRabbit Verify — sandboxed app testing](https://docs.coderabbit.ai/verify)
- [Security overview — Deep Scan, blast radius](https://docs.coderabbit.ai/security)
- [CLI and IDE overview](https://docs.coderabbit.ai/cli-ide-overview)
- [Reviewing — suggestion anchoring rules](https://docs.coderabbit.ai/change-stack/reviewing)
- [Chat guide](https://docs.coderabbit.ai/guide/chat)

### PR-Agent (open source, MIT)

- [Repository README — features, platforms, models](https://github.com/The-PR-Agent/pr-agent)
- [Review command docs — inline anchoring, suggestions, per-commit, auto-approval](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/commands/review.md)
- [Self-reflection docs — removed in 0.51](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/self_reflection.md)
- [Dynamic context](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/dynamic_context.md)
- [Compression strategy](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/core-abilities/compression_strategy.md)
- [Supported platforms](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/overview/supported_platforms.md)
- [Changing a model — LiteLLM, fallbacks](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/usage-guide/changing_a_model.md)
- [Automations and usage — push triggers, incremental `-i`](https://github.com/The-PR-Agent/pr-agent/blob/main/docs/docs/usage-guide/automations_and_usage.md)
- [Default configuration (`configuration.toml`)](https://github.com/The-PR-Agent/pr-agent/blob/main/pr_agent/settings/configuration.toml)

### Adjacent tools

- [reviewdog README — filter modes, reporters, suggestions, exit codes](https://github.com/reviewdog/reviewdog)
- [Danger JS — what it is](https://danger.systems/js/)
- [Danger JS DSL reference](https://danger.systems/js/reference.html)
- [GitHub Docs — CodeQL code scanning](https://docs.github.com/en/code-security/concepts/code-scanning/codeql/codeql-code-scanning)
- [CodeQL — about data flow analysis](https://codeql.github.com/docs/writing-codeql-queries/about-data-flow-analysis/)

### shadow (this checkout)

- [PLAN.md](PLAN.md) — D1–D29, §4 schema, §6 scoring, §9 phases
- [AGENTS.md](../AGENTS.md) — non-negotiables, traps, current state
- `src/review/pipeline.ts` — single model call, tool evidence, validation
- `src/prompt/index.ts` — system prompt, context limits, untrusted fencing
- `src/tools/index.ts` — eight tool runners, hunk acceptance
- `src/action/publish.ts` — inline noise cap, check gate, delta replies
- `src/config/index.ts` — defaults, including `budget.maxInlineComments` and `maxRequestsPerHour`

---

## Appendix A — how shadow was measured

Run on 2026-12-06 from `/home/goutamsharma/personal-projects/shadow`:

```
$ bun test
 153 pass
 1 skip
 0 fail
 582 expect() calls
Ran 154 tests across 16 files. [9.51s]
```

The one skip is the opt-in live-model test (`SHADOW_LIVE=1`). The suite covers the diff/tools
pipeline, prompt and model-output parsing, report rendering, GitHub posting, action routing, delta
re-reviews, skills, describe/ask, and a real-tool integration test that skips only when a binary
is absent.

Other facts read from source, not inferred:

- Eight runners: `tsc`, `eslint`, `biome`, `ruff`, `mypy`, `semgrep`, `gitleaks`, `osv`.
- Fifteen local Semgrep rules: the four eval/shell rules plus exec string concatenation, SQL
  concatenation (JS/TS and Python), `dangerouslySetInnerHTML`, path join with request input,
  `pickle.loads`, unsafe `yaml.load`, disabled TLS verification (JS/TS and Python), and
  hardcoded credentials (JS/TS and Python).
- One model call in `src/review/pipeline.ts`; output cap 8,000 tokens; input budget 142,000
  tokens; 400 rendered lines per file; 3 context lines per hunk.
- Finding caps: 20 model findings; inline default 5, hard cap 20.
- GitHub-only writer; no SARIF yet (phase 5 remaining in PLAN §9).
