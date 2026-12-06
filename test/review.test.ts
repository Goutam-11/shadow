import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { ModelError, createOpenCodeClient } from "../src/model.ts";
import type { ReviewReport } from "../src/report.ts";
import { createSeededBugRepo } from "./fixtures/seeded-bug/setup.ts";

function findRuff(): string | undefined {
  const fromPath = Bun.which("ruff");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "home", ".local", "bin", "ruff");
  return existsSync(local) ? local : undefined;
}

const recorded = JSON.parse(
  readFileSync(join(import.meta.dir, "recorded", "seeded-bug.json"), "utf8"),
) as unknown;

function recordedClient() {
  return createOpenCodeClient({
    apiKey: "test-key",
    model: "deepseek-v4.1-flash",
    fetchImpl: async () =>
      new Response(JSON.stringify(recorded), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
}

describe("shadow review — phase 2", () => {
  const ruffPath = findRuff();
  const reviewTest = ruffPath === undefined ? test.skip : test;

  reviewTest("recorded run emits the walkthrough and the seeded blocker", async () => {
    if (ruffPath === undefined) return;
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "json"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
        modelClient: recordedClient(),
      });

      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as ReviewReport;

      expect(report.version).toBe(1);
      expect(report.tool).toEqual({ name: "shadow", version: "0.1.0" });
      expect(report.target.mode).toBe("local");
      expect(report.model).toEqual({
        id: "deepseek-v4.1-flash",
        provider: "opencode-go",
        inputTokens: 48213,
        outputTokens: 3120,
      });
      expect(report.diff.filesReviewed).toBe(3);
      expect(report.diff.filesSkipped).toEqual([{ path: "bun.lockb", reason: "lockfile" }]);
      expect(report.summary.verdict).toBe("request_changes");
      expect(report.summary.effort).toBeGreaterThanOrEqual(1);
      expect(report.summary.effort).toBeLessThanOrEqual(5);
      // One blocker, no security finding, no truncation: display-only band.
      expect(report.summary.risk).toBe("high");
      expect(report.summary.counts.blocker).toBe(1);
      expect(report.walkthrough.files).toHaveLength(3);
      expect(report.walkthrough.diagram).toContain("sequenceDiagram");
      expect(report.walkthrough.diagram).not.toContain("```");
      expect(report.error).toBeUndefined();

      const blocker = report.findings.find((finding) => finding.rule === "logic/ordering");
      expect(blocker).toBeDefined();
      expect(blocker?.path).toBe("src/install.ts");
      expect(blocker?.line).toBe(42);
      expect(blocker?.severity).toBe("blocker");
      expect(blocker?.id).toMatch(/^[0-9a-f]{8}$/);

      const f401 = report.findings.find((finding) => finding.rule === "ruff/F401");
      expect(f401).toBeDefined();
      expect(f401?.path).toBe("src/bake.py");
      expect(f401?.line).toBe(7);
    } finally {
      fixture.cleanup();
    }
  });

  test("a model failure is visible and never looks like a clean review", async () => {
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "json"], {
        cwd: fixture.root,
        home,
        modelClient: {
          complete: async () => {
            throw new ModelError("model returned 500 twice", 2, 500);
          },
        },
      });

      expect(result.code).toBe(2);
      expect(result.out).toContain("review failed");
      expect(result.out).toContain("model returned 500 twice");
    } finally {
      fixture.cleanup();
    }
  });

  reviewTest("markdown renders exactly one mermaid block", async () => {
    if (ruffPath === undefined) return;
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "md"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
        modelClient: recordedClient(),
      });

      expect(result.code).toBe(0);
      expect(result.out).toContain("shadow review");
      expect(result.out).toContain("src/install.ts:42");
      expect(result.out).toMatch(/```mermaid/g);
      expect(result.out.match(/```mermaid/g)?.length).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });
});
