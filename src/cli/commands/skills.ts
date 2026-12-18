/**
 * `shadow skills` — install the embedded SKILL.md sources into an agent's skill
 * directory. The skill then runs the CLI and interprets its JSON.
 */

import { installSkills, shadowOnPath } from "../../skills.ts";
import { parseSkillsArgs } from "../args.ts";
import { SKILLS_HELP } from "../help.ts";
import { hasHelp } from "../helpers.ts";
import type { CliOptions, CliResult } from "../types.ts";

export function runSkills(args: readonly string[], options: CliOptions): CliResult {
  if (args.length === 0 || hasHelp(args)) return { code: 0, out: SKILLS_HELP };
  if (args[0] !== "install") {
    return { code: 2, out: `unknown skills command: ${args[0]}\n\n${SKILLS_HELP}` };
  }

  const parsed = parseSkillsArgs(args.slice(1));
  if (!parsed.ok) return parsed.result;

  const installed = installSkills({
    target: parsed.args,
    cwd: options.cwd ?? process.cwd(),
    ...(options.home === undefined ? {} : { home: options.home }),
  });
  const lines = installed.map((skill) => `installed ${skill.name} -> ${skill.path}`);
  if (!shadowOnPath(options.pathEnv ?? process.env.PATH ?? "")) {
    lines.push(
      "warning: `shadow` is not on PATH; the installed skills invoke `shadow`. " +
        "Add the release binary (or dist/shadow) to PATH, then run `shadow --version`.",
    );
  }
  return {
    code: 0,
    out: lines.join("\n"),
  };
}
