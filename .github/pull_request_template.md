<!--
Keep this body as a design record, not a changelog. Delete sections that do not
apply — never pad with "n/a".

Stacking rule: `Closes #N` only fires against the default branch. If this PR
targets another branch, it must be retargeted to `main` before merge, and the
merged tree must be verified with `git ls-tree origin/main`.
-->

# Why

<!-- The problem, in behaviour-facing terms. Link the issue instead of duplicating it. -->

# What changed

<!-- The smallest useful change. Say what was intentionally left unchanged. Commit list. -->

# Visuals

<!-- One mermaid diagram that actually explains the change:
     sequenceDiagram for a flow, flowchart for branches, stateDiagram-v2 for a lifecycle,
     erDiagram for schema. One good diagram beats three. -->

# Validation and proof

| Check | Command | Actual result |
| --- | --- | --- |
| _to fill_ | _to fill_ | _to fill_ |

<!-- Real numbers, counts, test names. State plainly what was NOT verified and why. -->

# CLI proof

```
$ _command_
_output_
```

<!-- Delete when there is no terminal surface. -->

# Risk and rollback

<!-- The specific risk, then the rollback path. -->

# Checklist

- [ ] `bun run check` is green
- [ ] The new test fails without this change
- [ ] No new dependency without a stated reason
- [ ] `docs/PLAN.md` amended if a decision changed (with the reason in the diff)
- [ ] Every decision-table row still holds
- [ ] Plain statement of what was not verified
