import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, VERSION } from "../src/cli.ts";

const pkg = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
) as { version: string };

async function withScratch(fn: (cwd: string, home: string) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "shadow-cli-"));
  const cwd = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  try {
    await fn(cwd, home);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("shadow cli", () => {
  test("VERSION matches package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  test("--version prints the version and exits 0", async () => {
    expect(await run(["--version"])).toEqual({ code: 0, out: VERSION });
  });

  test("--help prints usage and exits 0", async () => {
    const result = await run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage: shadow <command>");
    expect(result.out).toContain("Exit codes:");
    expect(result.out).toContain("config");
    expect(result.out).toContain("init");
    expect(result.out).not.toContain("\n  fix ");
  });

  test("no arguments is bad usage", async () => {
    const result = await run([]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("Usage: shadow <command>");
  });

  test("unknown command exits 2 and names it", async () => {
    const result = await run(["frobnicate"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("unknown command: frobnicate");
  });

  test("fix is still the only planned command", async () => {
    const result = await run(["fix"]);
    expect(result.code).toBe(2);
    expect(result.out).toContain("docs/PLAN.md §9");
  });

  test("describe and pr reject missing arguments without a model call", async () => {
    expect((await run(["describe", "--bad-flag"])).code).toBe(2);
    expect((await run(["pr"])).code).toBe(2);
    expect((await run(["pr", "11", "unknown"])).code).toBe(2);
    expect((await run(["pr", "11", "ask", "--format", "json", "why?"])).code).toBe(2);
    expect((await run(["pr", "11", "ask"])).code).toBe(2);
  });

  test("review --help exits 0 and lists every review flag", async () => {
    const result = await run(["review", "--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("shadow review");
    for (const flag of ["--format", "--staged", "--branch", "--post", "--suppress", "--help"]) {
      expect(result.out).toContain(flag);
    }
    expect(result.out).not.toContain("No model");
    expect(result.out).toContain("deterministic tools and the model");
  });

  test("per-command help documents each command's flags", async () => {
    expect((await run(["init", "--help"])).out).toContain("--dry-run");
    expect((await run(["describe", "--help"])).out).toContain("--post");
    expect((await run(["pr", "--help"])).out).toContain("--format");
    expect((await run(["fix", "--help"])).out).toContain("--from");
    expect((await run(["fix", "--help"])).out).toContain("--dry-run");
    expect((await run(["skills", "--help"])).out).toContain("--target");
    expect((await run(["config", "--help"])).out).toContain("config check");
  });

  test("config check prints the resolved config and the source of each value", async () => {
    await withScratch(async (cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "model: repo-model\nbudget:\n  maxInlineComments: 5\n");

      const result = await run(["config", "check"], { cwd, home });

      expect(result.code).toBe(0);
      expect(result.out).toContain('"model": "repo-model"');
      expect(result.out).toContain('model = "repo-model" (repo)');
      expect(result.out).toContain("budget.maxInlineComments = 5 (repo)");
      expect(result.out).toContain('review.verify = "off" (default)');
      expect(result.out).toContain("version = 1 (default)");
    });
  });

  test("config check exits 2 and names an unknown top-level key", async () => {
    await withScratch(async (cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "modl: deepseek-v4.1-flash\n");

      const result = await run(["config", "check"], { cwd, home });

      expect(result.code).toBe(2);
      expect(result.out).toContain("modl");
    });
  });

  test("review exits 2 on invalid config before touching git", async () => {
    await withScratch(async (cwd, home) => {
      writeFileSync(join(cwd, ".review.yml"), "modl: deepseek-v4.1-flash\n");

      const result = await run(["review"], { cwd, home });

      expect(result.code).toBe(2);
      expect(result.out).toContain("modl");
      expect(result.out).not.toContain("not implemented");
    });
  });

  test("a malformed feedback entry exits 2 and names the key", async () => {
    await withScratch(async (cwd, home) => {
      writeFileSync(
        join(cwd, ".review.yml"),
        ["feedback:", '  - path: "src/app.ts"', ""].join("\n"),
      );

      const result = await run(["review"], { cwd, home });

      expect(result.code).toBe(2);
      expect(result.out).toContain("feedback[0].reason");
      expect(result.out).not.toContain("not implemented");
    });
  });

  test("config check reports the feedback entry count", async () => {
    await withScratch(async (cwd, home) => {
      writeFileSync(
        join(cwd, ".review.yml"),
        [
          "feedback:",
          '  - path: "src/app.ts"',
          '    reason: "Intentional legacy behaviour."',
          "",
        ].join("\n"),
      );

      const result = await run(["config", "check"], { cwd, home });

      expect(result.code).toBe(0);
      expect(result.out).toContain("feedback entries: 1");
      expect(result.out).toContain("src/app.ts");
    });
  });
});
