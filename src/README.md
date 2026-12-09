# Source layout

The public entry points stay at the old paths as **thin facades**:

```
src/action.ts   -> src/action/index.ts
src/cli.ts      -> src/cli/index.ts
src/config.ts   -> src/config/index.ts
src/context.ts  -> src/context/index.ts
src/describe.ts -> src/describe/index.ts
src/git.ts      -> src/git/index.ts
src/github.ts   -> src/github/index.ts
src/model.ts    -> src/model/index.ts
src/prompt.ts   -> src/prompt/index.ts
src/report.ts   -> src/report/index.ts
src/review.ts   -> src/review/index.ts
src/tools.ts    -> src/tools/index.ts
src/verify.ts   -> src/verify/index.ts
```

Why facades: `package.json` points `bin` at `src/cli.ts`, the review workflow runs
`bun src/action.ts`, and the tests import the public paths. The facade keeps those
contracts stable while the implementation lives in a folder.

```
src/
  action/       event routing, PR commands, publishing, checks, failures, markers
  cli/          argument parsing + command handlers
  config/       schema, defaults, layered load/validate
  context/      bounded repo context from the diff (imports, callers, tests)
  describe/     describe and ask pipelines
  git/          git exec, refs, diff, classification, caps
  github/       typed REST client (the only GitHub writer)
  model/        OpenCode Go client (the only model caller)
  prompt/       review/describe/ask prompts and diff rendering
  report/       report types, formulas, markdown/walkthrough/inline serialisers
  review/       review pipeline, model-output parser, report builder, mermaid
  tools/        deterministic tool runners (tsc, eslint, biome, ruff, mypy, semgrep, gitleaks, osv)
  verify/       one refutation pass over candidate model findings
  skills/       embedded SKILL.md sources + install
  version.ts    shared VERSION
```

## Dependency direction

```
cli ──▶ action ──▶ review ──▶ git, tools, prompt, model
             │          ├──▶ report
             │          ├──▶ context (reads git, never the network)
             │          └──▶ verify  (one extra model call)
             ├──▶ github (writes only)
             ├──▶ describe
             └──▶ config
```

- `src/git/` is the only code that shells out to `git`.
- `src/github/` is the only code that mutates GitHub.
- `src/report/` is the only serialiser.
- `src/model/` is the only module that calls the model endpoint; the verifier
  pass goes through the same client seam, so request accounting stays in one place.
- `src/context/` and `src/review/feedback.ts` read git only through the `src/git.ts`
  facade; neither writes anything.
- Everything else consumes typed objects.

Do not import a sibling folder's internals directly; import its `index.ts` (or the
root facade) so the boundary stays explicit. Tests import the root facades.

## Rules for future modules

1. One responsibility per folder; if a file passes ~400 lines, split by responsibility.
2. Keep the public facade in sync when adding an export.
3. No behaviour change in a pure move/split; keep the tests green before and after.
4. A new writer to an external system belongs in its own folder with a one-line rule
   in `AGENTS.md`, not inside `review/` or `action/`.
