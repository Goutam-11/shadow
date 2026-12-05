/**
 * Help text for the `shadow` CLI: the top-level usage block plus one page per
 * command. Pure strings — no parsing, no side effects. Output text is interface:
 * keep it byte-identical when adding flags.
 */

import { VERSION } from "../version.ts";

export const USAGE = `shadow ${VERSION} — personal pull-request reviewer

Usage: shadow <command> [options]

Commands:
  review      Review local changes against origin/main
  describe    Write a PR body in the repo's template
  pr <n>      Review or respond to a pull request
  fix         Apply high-confidence suggestions from a report
  skills      Install the agent skills into ~/.agents/skills
  config      Inspect the resolved configuration (config check)

Options:
  --version   Print the version
  --help      Print this help

Run \`shadow <command> --help\` for that command's flags.

Exit codes:
  0  success
  2  bad usage or invalid config
  4  request-budget guard stopped the run`;

export const REVIEW_HELP = `shadow review — review local changes against origin/main

Usage: shadow review [options]

Options:
  --format <md|json>        Output format (default: md); sarif lands in phase 5   [D19]
  --staged                  Review the staged diff instead of the working tree     [D18]
  --branch <ref>            Base ref (default: origin/main)                       [D18]
  --post                    Write the review to the branch's GitHub PR            [D22]
  --suppress <rule>         Drop a rule for this run (repeatable)                 [D21]
  -h, --help                Print this help

Phase 1 runs git, deterministic tools and the report serialisers. No model.`;

export const DESCRIBE_HELP = `shadow describe — write a PR body in the repo's template

Usage: shadow describe [options]

Options:
  --format <md|json>  Output format (default: md)
  --staged            Describe the staged diff instead of the working tree
  --branch <ref>      Base ref (default: origin/main)
  --post              Patch the branch's PR body (only if it has <!-- shadow:describe -->)
  -h, --help          Print this help

The validation table is always emitted with placeholder rows.`;

export const PR_HELP = `shadow pr — review, describe or ask about a pull request

Usage: shadow pr <number> [review|describe|ask] [options]

Options:
  --format <md|json>        Output format (default: md); sarif lands in phase 5 [D19]
  --post                    Write to GitHub (writes require this)               [D22]
  -h, --help                Print this help

The checkout must be the PR head. \`describe --post\` patches the body only when
it contains <!-- shadow:describe -->.`;

export const FIX_HELP = `shadow fix — apply high-confidence suggestions from a JSON report

Usage: shadow fix --from <report.json> [--dry-run]

Options:
  --from <path>  JSON report produced by \`shadow review --format json\`
  --dry-run      Print the unified diff without touching files
  -h, --help     Print this help

docs/PLAN.md §9 phase 5 implements this command.`;

export const SKILLS_HELP = `shadow skills — install the agent skills

Usage: shadow skills install [--target <dsh|opencode>]

Options:
  --target <dsh|opencode>  Install target (default: dsh)  [M6]
  -h, --help               Print this help

Writes three SKILL.md directories; the skill runs the CLI and interprets JSON.`;

export const CONFIG_HELP = `shadow config — inspect configuration

Usage: shadow config check

Subcommands:
  check   Print the resolved config and the source of each value

Options:
  -h, --help  Print this help`;

/** Commands documented but not implemented yet: `--help` succeeds, anything else is usage error. */
export const PLANNED_HELP: Readonly<Record<string, string>> = {
  fix: FIX_HELP,
};
