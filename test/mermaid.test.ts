import { describe, expect, test } from "bun:test";
import type { DiffFile } from "../src/git.ts";
import { parseModelReview, sanitiseDiagram, sanitiseMermaidLabels } from "../src/review.ts";

/**
 * Regression for the diagram in the phase-3 throwaway PR: GitHub's Mermaid
 * parser rejects `A[add(left, right)]`; labels must be quoted.
 */
const broken = [
  "flowchart TD",
  "  A[add(left, right)] --> B[return left + right]",
  "  B --> C[caller receives sum]",
].join("\n");

const file: DiffFile = {
  path: "sandbox/math.ts",
  status: "added",
  additions: 2,
  deletions: 0,
  content: "export function add(left: number, right: number): number {\n  return left + right;\n}\n",
  ranges: [{ start: 1, end: 3 }],
  truncated: false,
  keptLines: 3,
  totalLines: 3,
};

describe("mermaid labels", () => {
  test("quotes flowchart labels that contain parentheses", () => {
    expect(sanitiseMermaidLabels(broken)).toBe(
      [
        "flowchart TD",
        '  A["add(left, right)"] --> B["return left + right"]',
        '  B --> C["caller receives sum"]',
      ].join("\n"),
    );
  });

  test("leaves already-quoted labels alone", () => {
    const quoted = 'flowchart TD\n  A["already quoted"] --> B["again"]';
    expect(sanitiseMermaidLabels(quoted)).toBe(quoted);
  });

  test("quotes edge labels and brace labels", () => {
    expect(sanitiseMermaidLabels('flowchart LR\n  A -->|yes, really| B{is it?}')).toBe(
      'flowchart LR\n  A -->|"yes, really"| B{"is it?"}',
    );
  });

  test("keeps array subscripts and quoted pipes intact", () => {
    expect(sanitiseMermaidLabels('flowchart TD\n  A[arr[0]] --> B["x|y"]')).toBe(
      'flowchart TD\n  A["arr[0]"] --> B["x|y"]',
    );
  });

  test("quotes every edge label in a chain", () => {
    expect(sanitiseMermaidLabels("flowchart LR\n  A -->|a, b| B -->|c| C")).toBe(
      'flowchart LR\n  A -->|"a, b"| B -->|"c"| C',
    );
  });

  test("skips comments and front matter before the flowchart", () => {
    const diagram = [
      "---",
      "title: add",
      "---",
      "%%{init: {'theme':'dark'}}%%",
      "flowchart TD",
      "  A[add(left, right)] --> B[sum]",
    ].join("\n");
    const result = sanitiseMermaidLabels(diagram);
    expect(result).toContain('A["add(left, right)"]');
    expect(result).toContain("title: add");
    expect(result).toContain("%%{init:");
  });

  test("preserves double-delimiter shapes while quoting their labels", () => {
    expect(sanitiseMermaidLabels("flowchart TD\n  A((circle)) --> B[[subroutine]]")).toBe(
      'flowchart TD\n  A(("circle")) --> B[["subroutine"]]',
    );
    expect(sanitiseMermaidLabels("flowchart TD\n  A{{hexagon}} --> B([stadium])")).toBe(
      'flowchart TD\n  A{{"hexagon"}} --> B(["stadium"])',
    );
    expect(sanitiseMermaidLabels("flowchart TD\n  A[/parallelogram/]")).toBe(
      'flowchart TD\n  A[/"parallelogram"/]',
    );
  });

  test("does not re-enter front matter after a later rule", () => {
    const diagram = ["---", "title: t", "---", "flowchart TD", "  A[one]", "  ---", "  B[two]"].join(
      "\n",
    );
    const result = sanitiseMermaidLabels(diagram);
    expect(result).toContain('A["one"]');
    expect(result).toContain('B["two"]');
  });

  test("does not touch sequence diagrams", () => {
    const sequence = "sequenceDiagram\n  A->>B: add(left, right)\n  B-->>A: sum";
    expect(sanitiseMermaidLabels(sequence)).toBe(sequence);
  });

  test("the model pipeline repairs the broken diagram", () => {
    const content = JSON.stringify({
      summary: { oneLine: "Fix add." },
      walkthrough: {
        files: [{ path: "sandbox/math.ts", purpose: "add()", risk: "low" }],
        diagram: broken,
        risks: [],
      },
      findings: [],
    });

    const parsed = parseModelReview(content, [file], 20);

    expect(parsed.walkthrough.diagram).toContain('A["add(left, right)"]');
    expect(parsed.walkthrough.diagram).not.toContain("A[add(left, right)]");
  });

  test("sanitiseDiagram rejects an empty or non-diagram value", () => {
    expect(sanitiseDiagram("")).toBeUndefined();
    expect(sanitiseDiagram("This is not a diagram")).toBeUndefined();
    expect(sanitiseDiagram(`\`\`\`mermaid\n${broken}\n\`\`\``)).toContain('A["add(left, right)"]');
  });
});
