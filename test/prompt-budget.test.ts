import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import type { ModelRequest } from "../src/model.ts";
import { PROMPT_TOKEN_BUDGET, buildUserPromptPack } from "../src/prompt.ts";
import { buildReport, reviewLocal } from "../src/review.ts";
import { commitAll, git, makeRepo } from "./helpers/repo.ts";

const MAX_PROMPT_CHARS = (PROMPT_TOKEN_BUDGET * 4);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function bigFile(path: string, lineCount: number, lineChars: number): DiffFile {
  const content = `${Array.from(
    { length: lineCount },
    (_, index) =>
      `export const value_${String(index + 1).padStart(3, "0")} = "${"x".repeat(lineChars)}";`,
  ).join("\n")}\n`;
  return {
    path,
    status: "modified",
    additions: lineCount,
    deletions: 0,
    content,
    ranges: [{ start: 1, end: lineCount }],
    truncated: false,
    keptLines: lineCount,
    totalLines: lineCount,
  };
}

function pack(files: readonly DiffFile[]) {
  return buildUserPromptPack({
    files,
    skipped: [],
    truncated: [],
    toolFindings: [],
    toolNotes: [],
    instructions: "Keep it dry.",
    maxFindings: 20,
  });
}

function capturedCleanModel() {
  const prompts: ModelRequest[] = [];
  return {
    prompts,
    client: {
      async complete(request: ModelRequest) {
        prompts.push(request);
        return {
          content: JSON.stringify({
            summary: { oneLine: "No issues." },
            walkthrough: { files: [], diagram: "", assessment: [] },
            findings: [],
          }),
          usage: { inputTokens: 10, outputTokens: 10 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

function toolsOffConfig(root: string, home: string) {
  const config = loadConfig({ cwd: root, home }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.gitleaks = "off";
  config.tools.osv = "off";
  config.tools.tests = "off";
  return config;
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "shadow-budget-home-"));
  roots.push(home);
  return home;
}

describe("prompt budget packing — issue #48", () => {
  test("drops whole files by priority (generated, docs, tests, source) and reports them", () => {
    const files = [
      bigFile("dist/app.js", 300, 650),
      bigFile("docs/guide.md", 300, 650),
      bigFile("test/app.test.ts", 300, 650),
      bigFile("src/app.ts", 300, 650),
    ];
    const result = pack(files);

    expect(result.prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(result.omittedFiles).toEqual([
      { path: "dist/app.js", reason: "prompt_budget" },
      { path: "docs/guide.md", reason: "prompt_budget" },
    ]);
    expect(result.prompt).toContain("## File: src/app.ts");
    expect(result.prompt).toContain("## File: test/app.test.ts");
    expect(result.prompt).not.toContain("## File: dist/app.js");
    expect(result.prompt).not.toContain("## File: docs/guide.md");
    expect(result.prompt).toContain("<prompt_budget_omitted>");
    expect(result.prompt).toContain("dist/app.js (prompt_budget: omitted from the prompt");
    expect(result.prompt).toContain("docs/guide.md (prompt_budget: omitted from the prompt");
  });

  test("within one priority the largest file is dropped first", () => {
    const big = bigFile("src/big.ts", 400, 1200);
    const small = bigFile("src/small.ts", 200, 400);
    const result = pack([small, big]);

    expect(result.prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(result.omittedFiles).toEqual([{ path: "src/big.ts", reason: "prompt_budget" }]);
    expect(result.prompt).toContain("## File: src/small.ts");
    expect(result.prompt).not.toContain("## File: src/big.ts");
  });

  test("a single oversized file is cut only at line boundaries and reported as truncated", () => {
    const filler = "x".repeat(1500);
    const content = `${Array.from(
      { length: 400 },
      (_, index) => `export const row_${index} = "START_${index}_${filler}_END_${index}";`,
    ).join("\n")}\n`;
    const huge: DiffFile = {
      path: "src/huge.ts",
      status: "modified",
      additions: 400,
      deletions: 0,
      content,
      ranges: [{ start: 1, end: 400 }],
      truncated: false,
      keptLines: 400,
      totalLines: 400,
    };
    const result = pack([huge]);

    expect(result.omittedFiles).toEqual([]);
    expect(result.truncatedFile).toBeDefined();
    expect(result.truncatedFile?.path).toBe("src/huge.ts");
    expect(result.truncatedFile?.totalLines).toBe(400);
    expect(result.truncatedFile?.keptLines ?? 0).toBeGreaterThan(0);
    expect(result.truncatedFile?.keptLines ?? 0).toBeLessThan(400);
    expect(result.prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(result.prompt).not.toContain("[diff truncated to fit the prompt budget]");
    expect(result.prompt).toContain("<prompt_budget_omitted>");
    expect(result.prompt).toContain("src/huge.ts (prompt_budget: partially shown");

    const contentLines = result.prompt
      .split("\n")
      .filter((line) => line.includes("START_"));
    expect(contentLines.length).toBeGreaterThan(0);
    for (const line of contentLines) {
      const match = /START_(\d+)_.*_END_(\d+)";$/.exec(line);
      expect(match).not.toBeNull();
      expect(match?.[1]).toBe(match?.[2]);
    }
  });

  test("removed old-side lines count toward the prompt estimate", () => {
    const filler = "y".repeat(1500);
    const removedLines = Array.from({ length: 400 }, (_, index) => ({
      line: index + 1,
      text: `  // removed old row ${index} ${filler}`,
    }));
    const history: DiffFile = {
      path: "src/history.ts",
      status: "modified",
      additions: 0,
      deletions: 400,
      content: "export const now = 1;\n",
      ranges: [],
      removedLines,
      truncated: false,
      keptLines: 400,
      totalLines: 400,
    };
    const result = pack([history]);

    expect(result.prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(result.omittedFiles).toEqual([]);
    expect(result.truncatedFile?.path).toBe("src/history.ts");
    expect(result.truncatedFile?.keptLines ?? 0).toBeGreaterThan(0);
    expect(result.truncatedFile?.keptLines ?? 0).toBeLessThan(400);
    expect(result.prompt).toContain("removed old row 0");
  });

  test("a file whose first changed line alone exceeds the budget is omitted", () => {
    const line = `export const giant = "${"g".repeat(MAX_PROMPT_CHARS + 1000)}";\n`;
    const giant: DiffFile = {
      path: "src/giant.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      content: line,
      ranges: [{ start: 1, end: 1 }],
      truncated: false,
      keptLines: 1,
      totalLines: 1,
    };
    const result = pack([giant]);

    expect(result.truncatedFile).toBeUndefined();
    expect(result.omittedFiles).toEqual([
      { path: "src/giant.ts", reason: "prompt_budget" },
    ]);
    expect(result.prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(result.prompt).toContain("src/giant.ts (prompt_budget: omitted from the prompt");
    expect(result.prompt).not.toContain("gggggggggg");
  });

  test("buildReport never counts or lists prompt-omitted files as reviewed", () => {
    const reviewed: DiffFile = bigFile("src/a.ts", 1, 10);
    const omitted: DiffFile = bigFile("src/b.ts", 1, 10);
    const report = buildReport({
      files: [reviewed, omitted],
      skipped: [],
      truncated: [{ path: "src/b.ts", keptLines: 50, totalLines: 100 }],
      promptOmittedFiles: [{ path: "src/b.ts", reason: "prompt_budget" }],
      findings: [],
      target: { headSha: "a".repeat(40), baseRef: "origin/main", mergeBase: "b".repeat(40) },
      model: null,
      oneLine: "clean",
      walkthroughFiles: [
        { path: "src/a.ts", purpose: "Source", risk: "medium" },
        { path: "src/b.ts", purpose: "Source", risk: "medium" },
      ],
      diagram: "flowchart LR\n  A --> B",
      risks: [],
    });

    expect(report.diff.filesReviewed).toBe(1);
    expect(report.diff.filesSkipped).toEqual([
      { path: "src/b.ts", reason: "prompt_budget" },
    ]);
    expect(report.diff.truncated).toEqual([]);
    expect(report.walkthrough.files.map((file) => file.path)).toEqual(["src/a.ts"]);
  });

  test("a large real diff reports every omitted file and warns in the walkthrough", async () => {
    const root = makeRepo();
    roots.push(root);
    const home = makeHome();
    const paths = Array.from({ length: 8 }, (_, index) => `src/file-${index}.ts`);
    for (const path of paths) write(root, path, "base\n");
    const base = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", base]);
    for (const path of paths) {
      write(
        root,
        path,
        `${Array.from(
          { length: 500 },
          (_, index) =>
            `export const line_${index} = "${"z".repeat(250)}";`,
        ).join("\n")}\n`,
      );
    }

    const model = capturedCleanModel();
    const review = await reviewLocal({
      cwd: root,
      config: toolsOffConfig(root, home),
      modelClient: model.client,
      format: "json",
      baseRef: "origin/main",
    });

    const prompt = model.prompts[0]?.user ?? "";
    expect(prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(prompt).not.toContain("[diff truncated to fit the prompt budget]");
    const omitted = review.report.diff.filesSkipped.filter(
      (file) => file.reason === "prompt_budget",
    );
    expect(omitted.length).toBeGreaterThan(0);
    expect(review.report.diff.filesReviewed).toBe(paths.length - omitted.length);
    expect(review.report.diff.filesReviewed).toBeLessThan(paths.length);
    expect(review.report.walkthrough.files).toHaveLength(review.report.diff.filesReviewed);
    for (const file of omitted) {
      expect(review.report.walkthrough.files.some((entry) => entry.path === file.path)).toBe(false);
      expect(prompt).not.toContain(`## File: ${file.path}`);
    }
    expect(
      review.report.walkthrough.risks.some(
        (risk) => risk.includes("prompt budget") && risk.includes("prompt_budget"),
      ),
    ).toBe(true);
    expect(prompt).toContain("<prompt_budget_omitted>");
  });

  test("a single oversized real file is truncated and reported in diff.truncated", async () => {
    const root = makeRepo();
    roots.push(root);
    const home = makeHome();
    write(root, "src/huge.ts", "base\n");
    const base = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", base]);
    write(
      root,
      "src/huge.ts",
      `${Array.from(
        { length: 400 },
        (_, index) => `export const row_${index} = "${"q".repeat(1500)}";`,
      ).join("\n")}\n`,
    );

    const model = capturedCleanModel();
    const review = await reviewLocal({
      cwd: root,
      config: toolsOffConfig(root, home),
      modelClient: model.client,
      format: "json",
      baseRef: "origin/main",
    });

    const prompt = model.prompts[0]?.user ?? "";
    expect(prompt.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(prompt).not.toContain("[diff truncated to fit the prompt budget]");
    expect(review.report.diff.filesReviewed).toBe(1);
    expect(review.report.diff.filesSkipped).toEqual([]);
    const truncated = review.report.diff.truncated.find((file) => file.path === "src/huge.ts");
    expect(truncated).toBeDefined();
    expect(truncated?.keptLines ?? 0).toBeGreaterThan(0);
    expect(truncated?.keptLines ?? 0).toBeLessThan(truncated?.totalLines ?? 0);
    expect(
      review.report.walkthrough.risks.some(
        (risk) => risk.includes("truncated at a line boundary") && risk.includes("prompt_budget"),
      ),
    ).toBe(true);
  });
});
