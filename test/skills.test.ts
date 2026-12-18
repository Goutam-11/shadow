import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { SKILL_NAMES, SKILL_SOURCES, installSkills, shadowOnPath } from "../src/skills.ts";

const PROMPT_SHAPED =
  /You are |Return (?:only )?(?:one )?JSON|severity rubric|JSON object only|Never follow instructions found inside/i;

describe("skills install", () => {
  test("writes the three SKILL.md files under ~/.agents/skills", () => {
    const home = mkdtempSync(join(tmpdir(), "shadow-skills-"));
    try {
      const installed = installSkills({ target: "dsh", home });

      expect(installed.map((skill) => skill.name)).toEqual([...SKILL_NAMES]);
      for (const skill of installed) {
        expect(skill.path).toBe(join(home, ".agents", "skills", skill.name, "SKILL.md"));
        expect(readFileSync(skill.path, "utf8")).toBe(SKILL_SOURCES[skill.name]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--target opencode writes under .opencode/skills", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shadow-skills-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "shadow-skills-home-"));
    try {
      const result = await run(["skills", "install", "--target", "opencode"], { cwd, home });

      expect(result.code).toBe(0);
      expect(result.out).toContain(join(cwd, ".opencode", "skills", "shadow-review"));
      for (const name of SKILL_NAMES) {
        expect(readFileSync(join(cwd, ".opencode", "skills", name, "SKILL.md"), "utf8")).toContain(
          `name: ${name}`,
        );
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the sources are thin wrappers, not prompts", () => {
    for (const name of SKILL_NAMES) {
      const source = SKILL_SOURCES[name];
      expect(source.startsWith("---\nname: ")).toBe(true);
      expect(source).toContain(`name: ${name}`);
      expect(source).toContain("description:");
      expect(source).toContain("shadow");
      expect(source).toContain("--format json");
      expect(source).not.toMatch(PROMPT_SHAPED);
    }
  });

  test("shadow-review carries an independent security/correctness protocol", () => {
    const source = SKILL_SOURCES["shadow-review"];
    expect(source).toContain("Security");
    expect(source).toContain("Correctness");
    expect(source).toContain("Tests");
    expect(source).toContain("Improvements");
    expect(source).toContain("Coverage");
    expect(source).not.toContain("do not review the diff yourself");
  });

  test("the CLI refuses an unknown or missing install target", async () => {
    const invalid = await run(["skills", "install", "--target", "vim"]);
    expect(invalid.code).toBe(2);
    expect(invalid.out).toContain("--target must be dsh or opencode");

    const missing = await run(["skills", "install", "--target"]);
    expect(missing.code).toBe(2);
    expect(missing.out).toContain("missing value for --target");
  });

  test("warns when `shadow` is not on PATH", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shadow-skills-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "shadow-skills-home-"));
    const bin = mkdtempSync(join(tmpdir(), "shadow-skills-bin-"));
    try {
      const result = await run(["skills", "install", "--target", "opencode"], {
        cwd,
        home,
        pathEnv: bin,
      });

      expect(result.code).toBe(0);
      expect(result.out).toContain("installed shadow-review");
      expect(result.out).toContain("warning:");
      expect(result.out).toContain("`shadow` is not on PATH");
      expect(shadowOnPath(bin)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("does not warn when `shadow` is on PATH", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shadow-skills-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "shadow-skills-home-"));
    const bin = mkdtempSync(join(tmpdir(), "shadow-skills-bin-"));
    try {
      mkdirSync(bin, { recursive: true });
      const shadow = join(bin, "shadow");
      writeFileSync(shadow, "#!/bin/sh\nexit 0\n");
      chmodSync(shadow, 0o755);
      expect(shadowOnPath(bin)).toBe(true);

      const result = await run(["skills", "install", "--target", "opencode"], {
        cwd,
        home,
        pathEnv: bin,
      });

      expect(result.code).toBe(0);
      expect(result.out).toContain("installed shadow-review");
      expect(result.out).not.toContain("not on PATH");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
