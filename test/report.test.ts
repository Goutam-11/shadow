import { describe, expect, test } from "bun:test";
import {
  countSeverities,
  effortFor,
  findingId,
  mergeRiskFor,
  renderWalkthrough,
  serialiseReport,
  verdictFor,
  type Finding,
  type MergeRiskInput,
  type ReviewReport,
} from "../src/report.ts";
import type { DiffFile } from "../src/git.ts";
import { buildReport } from "../src/review.ts";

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
  tool: { name: "shadow", version: "1.0.2" },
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
    risk: "low",
    counts: { blocker: 0, major: 0, minor: 0, nit: 1 },
  },
  walkthrough: {
    files: [{ path: "src/bake.py", purpose: "Python source", risk: "low" }],
    diagram: "flowchart LR\n  A[\"1 file\"] --> B[\"1 finding\"]",
    risks: [],
    assessment: ["Change: adds a config", "Security: none", "Tests: covered"],
  },
  findings: [finding],
};

describe("report formulas", () => {
  test("finding ids are stable and normalise the title", () => {
    const first = findingId("src/bake.py", "ruff/F401", "`os` imported but unused");
    const second = findingId("src/bake.py", "ruff/F401", "  `OS` IMPORTED BUT UNUSED  ");

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}$/);
    expect(first).not.toBe(findingId("src/bake.py", "ruff/F811", "`os` imported but unused"));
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

describe("merge risk", () => {
  const clean: MergeRiskInput = {
    counts: { blocker: 0, major: 0, minor: 0, nit: 0 },
    securityFindings: 0,
    skippedFiles: 0,
    truncatedFiles: 0,
    testsRan: true,
  };

  test("minimal: nothing found, nothing skipped or truncated, tests ran", () => {
    expect(mergeRiskFor(clean)).toBe("minimal");
  });

  test("low: minor noise, a skipped file, or no test run", () => {
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, nit: 1 } })).toBe("low");
    expect(mergeRiskFor({ ...clean, skippedFiles: 2 })).toBe("low");
    expect(mergeRiskFor({ ...clean, testsRan: false })).toBe("low");
  });

  test("moderate: a major, or a truncated file the review did not fully see", () => {
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, major: 1 } })).toBe("moderate");
    expect(mergeRiskFor({ ...clean, truncatedFiles: 1 })).toBe("moderate");
  });

  test("high: a blocker, three majors, or any security-category finding", () => {
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, blocker: 1 } })).toBe("high");
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, major: 3 } })).toBe("high");
    expect(mergeRiskFor({ ...clean, securityFindings: 1 })).toBe("high");
  });

  test("critical: two blockers, or one beside a security finding or truncation", () => {
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, blocker: 2 } })).toBe("critical");
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, blocker: 1 }, securityFindings: 1 })).toBe(
      "critical",
    );
    expect(mergeRiskFor({ ...clean, counts: { ...clean.counts, blocker: 1 }, truncatedFiles: 1 })).toBe(
      "critical",
    );
  });
});

describe("buildReport risk wiring", () => {
  const file: DiffFile = {
    path: "src/bake.ts",
    status: "modified",
    additions: 1,
    deletions: 0,
    content: "",
    ranges: [],
    truncated: false,
    keptLines: 1,
    totalLines: 1,
  };
  const base = {
    files: [file],
    skipped: [],
    truncated: [],
    findings: [],
    target: { headSha: "a".repeat(40), baseRef: "main", mergeBase: "b".repeat(40) },
    model: null,
    oneLine: "clean",
    walkthroughFiles: [],
    diagram: "flowchart LR\n  A --> B",
    risks: [],
  };

  test("a clean diff with a completed test run is minimal", () => {
    expect(buildReport({ ...base, testsRan: true }).summary.risk).toBe("minimal");
  });

  test("the same clean diff without a test run is low", () => {
    expect(buildReport({ ...base, testsRan: false }).summary.risk).toBe("low");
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
    expect(markdown).toContain("**Merge risk: low**");
    expect(markdown).toContain("**Assessment**");
    expect(markdown).toContain("- **Security:** none");
    expect(markdown.match(/```mermaid/g)?.length).toBe(1);
  });

  test("markdown table cells escape pipes, backticks, HTML and newlines", () => {
    const odd: ReviewReport = {
      ...report,
      walkthrough: {
        ...report.walkthrough,
        files: [
          {
            path: "src/a`b|c.ts",
            purpose: "Uses a | b and `x`\nplus <tag> & more",
            risk: "medium",
          },
        ],
      },
    };
    const markdown = serialiseReport(odd, "md");

    expect(markdown).toContain("`src/a&#96;b\\|c.ts`");
    expect(markdown).toContain("Uses a \\| b and &#96;x&#96; plus &lt;tag&gt; &amp; more");
  });
});

describe("walkthrough rendering", () => {
  test("why-table cells escape pipes, code spans and HTML, and clip long bodies", () => {
    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: [
        {
          ...finding,
          severity: "major",
          body: `a | b \`c\` <details> ${"x".repeat(220)}`,
        },
      ],
    });

    expect(body).toContain("a \\| b &#96;c&#96; &lt;details&gt;");
    expect(body).toContain("…");
    expect(body).not.toContain("<details> ");
  });

  test("assessment is visible and extra findings explain why they matter", () => {
    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: [
        {
          ...finding,
          severity: "major",
          body: "It breaks install ordering. Move the write above bake().",
        },
      ],
    });

    expect(body).toContain("**Merge risk: low**");
    expect(body).toContain("**Assessment**");
    expect(body).toContain("- **Security:** none");
    expect(body).toContain("Why it matters");
    expect(body).toContain("It breaks install ordering.");
  });
});
