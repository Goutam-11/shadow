import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, VERSION } from "../src/cli.ts";

const pkg = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
) as { version: string };

function withScratch(fn: (cwd: string, home: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "shadow-cli-"));
  const cwd = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  try {
    fn(cwd, home);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("shadow cli", () => {
  test("VERSION matches package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  test("--version prints the version and exits 0", () => {
    expect(run(["--version"])).toEqual({ code: 0, out: VERSION });
  });

  test("--help prints usage and exits 0", () => {
    const result = run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: shadow <command>");
    expect(result.out).toContain("Exit codes:");
    expect(result.out).toContain("config");
  });

  test("no arguments is bad usage", () => {
    const result = run([]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("Usage: shadow <command>");
  });

  test("unknown command exits 2 and names it", () => {
    const result = run(["frobnicate"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("unknown command: frobnicate");
  });

  test("planned commands exit 2 pointing at the plan", () => {
    for (const command of ["review", "describe", "pr", "fix", "skills"]) {
      const result = run([command]);
      expect(result.code).toBe(2);
      expect(result.out).toContain("docs/PLAN.md §9");
    }
  });

  test("review --help exits 0 and lists every review flag", () => {
    const result = run(["review", "--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("shadow review");
    for (const flag of ["--format", "--staged", "--branch", "--post", "--suppress", "--help"]) {
      expect(result.out).toContain(flag);
    }
  });

  test("per-command help documents each command's flags", () => {
    expect(run(["describe", "--help"]).out).toContain("--post");
    expect(run(["pr", "--help"]).out).toContain("--format");
    expect(run(["fix", "--help"]).out).toContain("--from");
    expect(run(["fix", "--help"]).out).toContain("--dry-run");
    expect(run(["skills", "--help"]).out).toContain("--target");
    expect(run(["config", "--help"]).out).toContain("config check");
  });

  test("config check prints the resolved config and the source of each value", () => {
    withScratch((cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "model: repo-model\nbudget:\n  maxInlineComments: 5\n");

      const result = run(["config", "check"], { cwd, home });

      expect(result.code).toBe(0);
      expect(result.out).toContain('"model": "repo-model"');
      expect(result.out).toContain('model = "repo-model" (repo)');
      expect(result.out).toContain("budget.maxInlineComments = 5 (repo)");
      expect(result.out).toContain("version = 1 (default)");
    });
  });

  test("config check exits 2 and names an unknown top-level key", () => {
    withScratch((cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "modl: kimi-k3\n");

      const result = run(["config", "check"], { cwd, home });

      expect(result.code).toBe(2);
      expect(result.out).toContain("modl");
    });
  });

  test("review loads and validates config before reporting that it is unimplemented", () => {
    withScratch((cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "modl: kimi-k3\n");

      const result = run(["review"], { cwd, home });

      expect(result.code).toBe(2);
      expect(result.out).toContain("modl");
      expect(result.out).not.toContain("not implemented");
    });
  });
});
