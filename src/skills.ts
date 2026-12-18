import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import shadowDescribe from "./skills/shadow-describe/SKILL.md" with { type: "text" };
import shadowPr from "./skills/shadow-pr/SKILL.md" with { type: "text" };
import shadowReview from "./skills/shadow-review/SKILL.md" with { type: "text" };

/** Skill sources are embedded so `shadow skills install` works from the compiled binary. */

export const SKILL_NAMES = ["shadow-review", "shadow-describe", "shadow-pr"] as const;
export type SkillName = (typeof SKILL_NAMES)[number];
export type SkillTarget = "dsh" | "opencode";

export const SKILL_SOURCES: Readonly<Record<SkillName, string>> = {
  "shadow-review": shadowReview,
  "shadow-describe": shadowDescribe,
  "shadow-pr": shadowPr,
};

export interface InstallSkillsOptions {
  target?: SkillTarget;
  cwd?: string;
  home?: string;
}

export interface InstalledSkill {
  name: SkillName;
  path: string;
}

/** True when the skills' `shadow` command resolves on the supplied PATH. */
export function shadowOnPath(pathValue: string = process.env.PATH ?? ""): boolean {
  return Bun.which("shadow", { PATH: pathValue }) !== null;
}

export function installSkills(options: InstallSkillsOptions = {}): InstalledSkill[] {
  const target = options.target ?? "dsh";
  const home = options.home ?? process.env.HOME ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const root =
    target === "dsh" ? join(home, ".agents", "skills") : join(cwd, ".opencode", "skills");

  const installed: InstalledSkill[] = [];
  for (const name of SKILL_NAMES) {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "SKILL.md");
    writeFileSync(path, SKILL_SOURCES[name], "utf8");
    installed.push({ name, path });
  }
  return installed;
}
