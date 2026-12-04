import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { run, VERSION } from "../src/cli.ts";

const pkg = JSON.parse(
  readFileSync(join(import.meta.dir, "..", "package.json"), "utf8"),
) as { version: string };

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
});
