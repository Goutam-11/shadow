# seeded-bug fixture

A tiny repo with three changed files and one skipped lockfile:

- `src/install.ts` — the ordering bug (`bake()` runs before `writeManifest()`), at line 42
- `src/bake.ts` — the reader of the manifest, changed alongside it
- `src/bake.py` — one unused import (`os`, line 7)
- `bun.lockb` — a lockfile, classified and skipped

`base/` is committed as `main` and `origin/main`. `head/` is overlaid as the
working-tree change, so `shadow review` sees three modified/untracked source
files and one modified lockfile.

## Run it

Prerequisite: `ruff` on `PATH` (pinned to `0.17.6` in CI):

```bash
uv tool install ruff==0.17.6
```

Then materialise the repo and review it:

```bash
repo=$(bun test/fixtures/seeded-bug/setup.ts)
cd "$repo"
SHADOW_RUFF="$(command -v ruff)" \
  bun "$OLDPWD/src/cli.ts" review --format json
```

The setup leaves the temp repo in place so it can be inspected; delete it when
done. No model and no network calls are involved in phase 1.
