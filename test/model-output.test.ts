import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../src/git.ts";
import {
  ModelOutputError,
  parseModelReview,
  sanitiseDiagram,
} from "../src/review.ts";

/** Narrow an indexed access without a non-null assertion. */
function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`missing item at ${index}`);
  return item;
}

const file: DiffFile = {
  path: "src/a.ts",
  status: "modified",
  additions: 2,
  deletions: 0,
  content: ["line 1", "line 2", "line 3", "line 4", "line 5"].join("\n"),
  ranges: [{ start: 2, end: 3 }],
  truncated: false,
  keptLines: 2,
  totalLines: 2,
};

function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    summary: { oneLine: "Fix the ordering." },
    walkthrough: {
      files: [{ path: "src/a.ts", purpose: "Source", risk: "medium" }],
      diagram: "flowchart LR\n  A --> B",
      risks: ["risk"],
    },
    findings: [
      {
        rule: "logic/ordering",
        severity: "blocker",
        category: "bug",
        path: "src/a.ts",
        line: 2,
        startLine: 2,
        side: "RIGHT",
        title: "Write before read.",
        body: "The read runs first. Move the write.",
        evidence: "model: cross-file read",
        suggestion: { startLine: 2, line: 3, replacement: "write();\nread();" },
        confidence: "high",
      },
    ],
    ...overrides,
  });
}

describe("model output validation", () => {
  test("accepts a valid finding anchored to a changed line", () => {
    const parsed = parseModelReview(body(), [file], 20);

    expect(parsed.dropped).toBe(0);
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.line).toBe(2);
    expect(parsed.findings[0]?.title).toBe("Write before read");
    expect(parsed.findings[0]?.id).toMatch(/^[0-9a-f]{8}$/);
    expect(parsed.findings[0]?.suggestion?.replacement).toBe("write();\nread();");
    expect(parsed.walkthrough.diagram).toContain("flowchart");
    // walkthrough.risks is pipeline-owned; model-supplied risks are ignored.
    expect(parsed.walkthrough.risks).toEqual([]);
  });

  test("accepts a bounded assessment and drops non-strings", () => {
    const parsed = parseModelReview(
      body({
        walkthrough: {
          files: [{ path: "src/a.ts", purpose: "Source", risk: "medium" }],
          diagram: "flowchart LR\n  A --> B",
          risks: [],
          assessment: ["Change: ordering", "", 7, "Security: none", "Tests: not covered"],
        },
      }),
      [file],
      20,
    );

    expect(parsed.walkthrough.assessment).toEqual([
      "Change: ordering",
      "Security: none",
      "Tests: not covered",
    ]);
  });

  test("drops a finding outside the changed hunks", () => {
    const raw = JSON.parse(body()) as Record<string, unknown>;
    const findings = raw.findings as Array<Record<string, unknown>>;
    at(findings, 0).line = 5;
    at(findings, 0).startLine = 5;

    const parsed = parseModelReview(JSON.stringify(raw), [file], 20);

    expect(parsed.findings).toEqual([]);
    expect(parsed.dropped).toBe(1);
  });

  test("accepts fenced JSON and sanitises the diagram", () => {
    const fenced = `\`\`\`json\n${body()}\n\`\`\``;
    const parsed = parseModelReview(fenced, [file], 20);

    expect(parsed.findings).toHaveLength(1);
    expect(parsed.walkthrough.diagram).not.toContain("```");
  });

  test("a missing walkthrough is generated instead of failing the review", () => {
    const parsed = parseModelReview(body({ walkthrough: null }), [file], 20);

    expect(parsed.walkthroughMissing).toBe(true);
    expect(parsed.walkthrough.files).toEqual([]);
    expect(parsed.walkthrough.assessment).toEqual([]);
    expect(parsed.findings).toHaveLength(1);
  });

  test("rejects a root without the required summary", () => {
    expect(() => parseModelReview('{"findings":[]}', [file], 20)).toThrow(ModelOutputError);
    expect(() => parseModelReview("not json", [file], 20)).toThrow(ModelOutputError);
  });

  test("caps findings at the requested budget", () => {
    const parsed = parseModelReview(body(), [file], 0);
    expect(parsed.findings).toEqual([]);
    expect(parsed.dropped).toBe(1);
  });

  test("omits an overlong suggestion but keeps the finding", () => {
    const raw = JSON.parse(body()) as Record<string, unknown>;
    const findings = raw.findings as Array<Record<string, unknown>>;
    const suggestion = at(findings, 0).suggestion as Record<string, unknown>;
    suggestion.replacement = Array.from({ length: 13 }, (_, index) => `line ${index}`).join("\n");

    const parsed = parseModelReview(JSON.stringify(raw), [file], 20);

    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
  });

  test("drops a suggestion replacement containing a code fence, keeping the finding", () => {
    const raw = JSON.parse(body()) as Record<string, unknown>;
    const findings = raw.findings as Array<Record<string, unknown>>;
    const suggestion = at(findings, 0).suggestion as Record<string, unknown>;
    suggestion.replacement = "```ts\nwrite();\nread();\n```";

    const parsed = parseModelReview(JSON.stringify(raw), [file], 20);

    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
    expect(parsed.suggestionsDropped).toBe(1);
  });

  test("filters walkthrough files that were not reviewed", () => {
    const raw = JSON.parse(body()) as Record<string, unknown>;
    const walkthrough = raw.walkthrough as Record<string, unknown>;
    walkthrough.files = [{ path: "src/other.ts", purpose: "Other", risk: "low" }];

    const parsed = parseModelReview(JSON.stringify(raw), [file], 20);

    expect(parsed.walkthrough.files).toEqual([]);
  });

  test("diagram sanitiser rejects fences and multiple blocks", () => {
    expect(sanitiseDiagram("```mermaid\nflowchart LR\n A-->B\n```")).toBe("flowchart LR\n A-->B");
    expect(sanitiseDiagram("flowchart LR\n A-->B\n```\nflowchart LR\n C-->D")).toBeUndefined();
    expect(sanitiseDiagram("not a diagram")).toBeUndefined();
  });
});
