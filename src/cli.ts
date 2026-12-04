#!/usr/bin/env bun
/**
 * shadow — personal pull-request reviewer.
 *
 * Phase 0 scaffold: argument routing only. The pipeline (diff → tools → prompt →
 * model → report → GitHub) starts at phase 1; see docs/PLAN.md §9.
 */

export const VERSION = "0.1.0";

const COMMANDS = ["review", "describe", "pr", "fix", "skills"] as const;

const USAGE = `shadow ${VERSION} — personal pull-request reviewer

Usage: shadow <command> [options]

Commands (planned; docs/PLAN.md §9 says which phase ships each one):
  review      Review local changes against origin/main
  describe    Write a PR body in the repo's template
  pr <n>      Review or respond to a pull request
  fix         Apply high-confidence suggestions from a report
  skills      Install the agent skills into ~/.agents/skills

Options:
  --version   Print the version
  --help      Print this help

Exit codes:
  0  success
  2  bad usage or invalid config
  4  request-budget guard stopped the run

No command is implemented yet; v0.1.0 ships argument routing only.`;

export interface CliResult {
  code: number;
  out: string;
}

export function run(argv: readonly string[]): CliResult {
  const first = argv[0] ?? "";

  if (first === "") return { code: 2, out: USAGE };
  if (first === "--version" || first === "-v") return { code: 0, out: VERSION };
  if (first === "--help" || first === "-h") return { code: 0, out: USAGE };

  if ((COMMANDS as readonly string[]).includes(first)) {
    return { code: 2, out: `${first}: not implemented yet — see docs/PLAN.md §9` };
  }

  return { code: 2, out: `unknown command: ${first}\n\n${USAGE}` };
}

if (import.meta.main) {
  const result = run(process.argv.slice(2));
  if (result.out) {
    if (result.code === 0) console.log(result.out);
    else console.error(result.out);
  }
  process.exit(result.code);
}
