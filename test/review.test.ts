import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { createSeededBugRepo } from "./fixtures/seeded-bug/setup.ts";
import type { ReviewReport } from "../src/report.ts";

function findRuff(): string | undefined {
  const fromPath = Bun.which("ruff");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "home", ".local", "bin", "ruff");
  return existsSync(local) ? local : undefined;
}

describe("shadow review — phase 1", () => {
  const ruffPath = findRuff();
  const ruffTest = ruffPath === undefined ? test.skip : test;

  ruffTest("emits a schema-valid json report for the seeded fixture", () => {
    if (ruffPath === undefined) return;

    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = run(["review", "--format", "json"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
      });

      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as ReviewReport;

      expect(report.version).toBe(1);
      expect(report.tool).toEqual({ name: "shadow", version: "0.1.0" });
      expect(report.target.mode).toBe("local");
      expect(report.target.baseRef).toBe("origin/main");
      expect(report.target.headSha).toMatch(/^[0-9a-f]{40}$/);
      expect(report.target.mergeBase).toMatch(/^[0-9a-f]{40}$/);
      expect(report.model).toBeNull();
      expect(report.diff.filesReviewed).toBe(3);
      expect(report.diff.filesSkipped).toEqual([{ path: "bun.lockb", reason: "lockfile" }]);
      expect(report.diff.truncated).toEqual([]);
      expect(report.walkthrough.files).toHaveLength(3);
      expect(report.walkthrough.diagram).toContain("flowchart");
      expect(report.walkthrough.diagram).not.toContain("```");
      expect(report.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      expect(report.summary.verdict).toBe("comment");
      expect(report.summary.counts.nit).toBeGreaterThanOrEqual(1);
      expect(report.error).toBeUndefined();

      const f401 = report.findings.find((finding) => finding.rule === "ruff/F401");
      expect(f401).toBeDefined();
      expect(f401?.path).toBe("src/bake.py");
      expect(f401?.line).toBe(7);
      expect(f401?.evidence).toBe("ruff F401");
    } finally {
      fixture.cleanup();
    }
  });

  ruffTest("renders markdown with exactly one mermaid block", () => {
    if (ruffPath === undefined) return;

    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = run(["review", "--format", "md"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
      });

      expect(result.code).toBe(0);
      expect(result.out).toContain("shadow review");
      expect(result.out).toContain("ruff/F401");
      expect(result.out.match(/```mermaid/g)?.length).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });
});
