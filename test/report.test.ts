import { describe, expect, test } from "bun:test";
import {
  countSeverities,
  effortFor,
  findingId,
  serialiseReport,
  verdictFor,
  type Finding,
  type ReviewReport,
} from "../src/report.ts";

const finding: Finding = {
  id: "7c31a4e2",
  rule: "ruff/F401",
  severity: "nit",
  category: "style",
  path: "src/bake.py",
  line: 7,
  side: "RIGHT",
  title: "`os` imported but unused",
  body: "`os` is imported but never referenced. Drop the import.",
  evidence: "ruff F401",
  confidence: "high",
};

const report: ReviewReport = {
  version: 1,
  tool: { name: "shadow", version: "0.1.0" },
  target: {
    mode: "local",
    headSha: "a".repeat(40),
    baseRef: "origin/main",
    mergeBase: "b".repeat(40),
  },
  generatedAt: "2026-12-05T00:00:00.000Z",
  model: null,
  diff: {
    filesReviewed: 1,
    filesSkipped: [{ path: "bun.lockb", reason: "lockfile" }],
    truncated: [],
  },
  summary: {
    verdict: "comment",
    oneLine: "`os` imported but unused",
    effort: 1,
    counts: { blocker: 0, major: 0, minor: 0, nit: 1 },
  },
  walkthrough: {
    files: [{ path: "src/bake.py", purpose: "Python source", risk: "low" }],
    diagram: "flowchart LR\n  A[\"1 file\"] --> B[\"1 finding\"]",
    risks: [],
  },
  findings: [finding],
};

describe("report formulas", () => {
  test("finding ids are stable and normalise the title", () => {
    const first = findingId("src/bake.py", 7, "ruff/F401", "`os` imported but unused");
    const second = findingId("src/bake.py", 7, "ruff/F401", "  `OS` IMPORTED BUT UNUSED  ");

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(first).not.toBe(findingId("src/bake.py", 8, "ruff/F401", "`os` imported but unused"));
  });

  test("severity counts include every level", () => {
    expect(countSeverities([finding])).toEqual({ blocker: 0, major: 0, minor: 0, nit: 1 });
  });

  test("verdict follows the plan formula", () => {
    expect(verdictFor({ blocker: 1, major: 0, minor: 0, nit: 0 })).toBe("request_changes");
    expect(verdictFor({ blocker: 0, major: 3, minor: 0, nit: 0 })).toBe("request_changes");
    expect(verdictFor({ blocker: 0, major: 1, minor: 0, nit: 0 })).toBe("comment");
    expect(verdictFor({ blocker: 0, major: 0, minor: 1, nit: 0 })).toBe("comment");
    expect(verdictFor({ blocker: 0, major: 0, minor: 0, nit: 1 })).toBe("comment");
    expect(verdictFor({ blocker: 0, major: 0, minor: 0, nit: 0 })).toBe("clean");
  });

  test("effort follows the plan formula and clamps to 1–5", () => {
    expect(
      effortFor({
        changedLines: 40,
        files: 2,
        newFiles: 0,
        touchesSecurity: false,
        touchesMigration: false,
        filesOutsideSrc: 0,
      }),
    ).toBe(1);

    expect(
      effortFor({
        changedLines: 300,
        files: 8,
        newFiles: 2,
        touchesSecurity: true,
        touchesMigration: false,
        filesOutsideSrc: 0,
      }),
    ).toBe(5);
  });
});

describe("serialisers", () => {
  test("json is the stable report shape", () => {
    expect(JSON.parse(serialiseReport(report, "json"))).toEqual(report);
  });

  test("markdown contains the verdict, the finding and exactly one mermaid block", () => {
    const markdown = serialiseReport(report, "md");

    expect(markdown).toContain("shadow review");
    expect(markdown).toContain("1 nit");
    expect(markdown).toContain("src/bake.py:7");
    expect(markdown).toContain("ruff/F401");
    expect(markdown).toContain("bun.lockb (lockfile)");
    expect(markdown.match(/```mermaid/g)?.length).toBe(1);
  });
});
