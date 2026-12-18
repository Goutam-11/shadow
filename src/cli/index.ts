/**
 * shadow — personal pull-request reviewer.
 *
 * The CLI barrel: argument routing and exit codes. Command handlers live in
 * `./commands/`, help text in `./help.ts`, flag parsing in `./args.ts`, and the
 * shared plumbing in `./helpers.ts`. Public API: `run`, `CliResult`,
 * `CliOptions`, `VERSION`.
 */

import { runConfig } from "./commands/config.ts";
import { runDescribe } from "./commands/describe.ts";
import { runInit } from "./commands/init.ts";
import { runPr } from "./commands/pr.ts";
import { runReview } from "./commands/review.ts";
import { runSkills } from "./commands/skills.ts";
import { PLANNED_HELP, USAGE } from "./help.ts";
import { hasHelp } from "./helpers.ts";
import type { CliOptions, CliResult } from "./types.ts";
import { VERSION } from "../version.ts";

export { VERSION };
export type { CliOptions, CliResult } from "./types.ts";

export async function run(argv: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  const first = argv[0] ?? "";

  if (first === "") return { code: 2, out: USAGE };
  if (first === "--version" || first === "-v") return { code: 0, out: VERSION };
  if (first === "--help" || first === "-h") return { code: 0, out: USAGE };

  const rest = argv.slice(1);

  if (first === "config") return runConfig(rest, options);
  if (first === "init") return runInit(rest, options);
  if (first === "review") return await runReview(rest, options);
  if (first === "describe") return await runDescribe(rest, options);
  if (first === "pr") return await runPr(rest, options);
  if (first === "skills") return runSkills(rest, options);

  const plannedHelp = PLANNED_HELP[first];
  if (plannedHelp !== undefined) {
    if (hasHelp(rest)) return { code: 0, out: plannedHelp };
    return { code: 2, out: `${first}: not implemented yet — see docs/PLAN.md §9` };
  }

  return { code: 2, out: `unknown command: ${first}\n\n${USAGE}` };
}
