import { describe, expect, test } from "bun:test";
import { classifyFailure } from "../src/action/failure.ts";
import { loadConfig } from "../src/config.ts";
import { cleanAnswer, DescribeOutputError, parseDescribeContent } from "../src/describe.ts";
import type { DiffFile } from "../src/git.ts";
import { ModelOutputError, parseModelReview, reviewLocal } from "../src/review.ts";
import {
  findingId,
  neutraliseMentions,
  renderDescribeBody,
  renderFailureComment,
  renderInlineComment,
  renderWalkthrough,
  serialiseReport,
  type Finding,
  type ReviewReport,
} from "../src/report.ts";
import { createSeededBugRepo } from "./fixtures/seeded-bug/setup.ts";

const diffFile: DiffFile = {
  path: "src/a.ts",
  status: "modified",
  additions: 2,
  deletions: 0,
  content: "line 1\nline 2\nline 3\n",
  ranges: [{ start: 2, end: 3 }],
  truncated: false,
  keptLines: 2,
  totalLines: 2,
};

const mentionFinding: Finding = {
  id: findingId("src/a.ts", "logic/ordering", "Ping @alice in title"),
  rule: "logic/ordering",
  severity: "blocker",
  category: "bug",
  path: "src/a.ts",
  line: 2,
  side: "RIGHT",
  title: "Ping @alice in title",
  body: [
    "Body mentions @bob.",
    "",
    "```ts",
    'const at = "@carol";',
    "```",
    "",
    "Inline `@dave` stays and @erin is prose.",
  ].join("\n"),
  evidence: "model: cross-file read by @frank",
  suggestion: { startLine: 2, line: 2, replacement: 'const value = "@grace";' },
  confidence: "high",
};

function mentionReport(): ReviewReport {
  return {
    version: 1,
    tool: { name: "shadow", version: "1.0.1" },
    target: {
      mode: "local",
      headSha: "a".repeat(40),
      baseRef: "main",
      mergeBase: "b".repeat(40),
    },
    generatedAt: "2026-12-05T00:00:00.000Z",
    model: null,
    diff: { filesReviewed: 1, filesSkipped: [], truncated: [] },
    summary: {
      verdict: "request_changes",
      oneLine: "Ping @alice now",
      effort: 1,
      risk: "high",
      counts: { blocker: 1, major: 0, minor: 0, nit: 0 },
    },
    walkthrough: {
      files: [{ path: "src/a.ts", purpose: "Pings @bob in purpose", risk: "medium" }],
      diagram: "sequenceDiagram\n  A->>B: @diagram",
      risks: ["tool note @oscar"],
      assessment: ["Change: ping @charlie"],
    },
    findings: [mentionFinding],
  };
}

describe("model risks are not trusted", () => {
  test("parse drops model walkthrough.risks and neutralises prose mentions", () => {
    const content = JSON.stringify({
      summary: { oneLine: "Ping @alice" },
      walkthrough: {
        files: [{ path: "src/a.ts", purpose: "Does @bob things", risk: "medium" }],
        diagram: "flowchart LR\n  A --> B",
        risks: ["MODEL RISK @charlie"],
        assessment: ["Change: ping @dave"],
      },
      findings: [],
    });

    const parsed = parseModelReview(content, [diffFile], 20);

    expect(parsed.walkthrough.risks).toEqual([]);
    expect(parsed.oneLine).toBe("Ping @\u200Balice");
    expect(parsed.walkthrough.files[0]?.purpose).toBe("Does @\u200Bbob things");
    expect(parsed.walkthrough.assessment).toEqual(["Change: ping @\u200Bdave"]);
  });

  test("the pipeline report does not put a model risk in the Checks notes", async () => {
    const fixture = createSeededBugRepo();
    try {
      const config = loadConfig({ cwd: fixture.root, home: `${fixture.root}/home` }).config;
      config.tools.eslint = "off";
      config.tools.biome = "off";
      config.tools.ruff = "off";
      config.tools.mypy = "off";
      config.tools.semgrep = "off";
      config.tools.gitleaks = "off";
      config.tools.osv = "off";
      const review = await reviewLocal({
        cwd: fixture.root,
        config,
        modelClient: {
          complete: async () => ({
            content: JSON.stringify({
              summary: { oneLine: "Ping @alice" },
              walkthrough: {
                files: [],
                diagram: "flowchart LR\n  A --> B",
                risks: ["MODEL RISK @charlie"],
                assessment: [],
              },
              findings: [],
            }),
            usage: { inputTokens: 10, outputTokens: 5 },
            model: "deepseek-v4.1-flash",
            attempts: 1,
          }),
        },
        format: "json",
        toolPaths: {},
      });

      expect(review.report.walkthrough.risks.some((risk) => risk.includes("MODEL RISK"))).toBe(false);
      expect(review.report.walkthrough.risks.some((risk) => risk.includes("@charlie"))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("mention neutralisation in serialisers", () => {
  test("prose mentions are neutralised while fenced and inline code stay exact", () => {
    const value = "Hi @alice and `@bob`.\n\n```ts\nconst x = \"@carol\";\n```\n\n@dave";

    expect(neutraliseMentions(value)).toBe(
      "Hi @\u200Balice and `@bob`.\n\n```ts\nconst x = \"@carol\";\n```\n\n@\u200Bdave",
    );
  });

  test("fence edge cases do not leave prose mentions live", () => {
    expect(neutraliseMentions("```foo``` and @alice")).toBe("```foo``` and @\u200Balice");
    expect(neutraliseMentions("``@alice`` and @bob")).toBe("``@alice`` and @\u200Bbob");
    expect(neutraliseMentions("~~~\nconst x = '@carol';\n~~~\n@dave")).toBe(
      "~~~\nconst x = '@carol';\n~~~\n@\u200Bdave",
    );
    // An unclosed fence is code to the end, matching GitHub's renderer.
    expect(neutraliseMentions("```\n@alice")).toBe("```\n@alice");
    // Four-space indentation is not a CommonMark fence; later prose still matters.
    expect(neutraliseMentions("    ```\n@alice")).toBe("    ```\n@\u200Balice");
    // A closing fence must be fence-only; longer closers close, trailing text does not.
    expect(neutraliseMentions("````\n@carol\n````\n@dave")).toBe(
      "````\n@carol\n````\n@\u200Bdave",
    );
    expect(neutraliseMentions("```\n@carol\n``` trailing\n@dave")).toBe(
      "```\n@carol\n``` trailing\n@dave",
    );
  });

  test("inline comments neutralise title/body but keep code and suggestion replacement", () => {
    const rendered = renderInlineComment(mentionFinding);

    expect(rendered).toContain("Ping @\u200Balice in title");
    expect(rendered).toContain("Body mentions @\u200Bbob");
    expect(rendered).toContain("@\u200Berin is prose");
    expect(rendered).toContain('const at = "@carol";');
    expect(rendered).toContain("Inline `@dave` stays");
    expect(rendered).toContain('const value = "@grace";');
    expect(rendered).not.toContain("@alice");
    expect(rendered).not.toContain("@bob");
    expect(rendered).not.toContain("@erin");
  });

  test("markdown and JSON reports neutralise every model-derived prose field", () => {
    const report = mentionReport();
    const markdown = serialiseReport(report, "md");
    const json = JSON.parse(serialiseReport(report, "json")) as ReviewReport;

    expect(markdown).toContain("Ping @\u200Balice now");
    expect(markdown).toContain("Pings @\u200Bbob in purpose");
    expect(markdown).toContain("**Change:** ping @\u200Bcharlie");
    expect(markdown).toContain("model: cross-file read by @\u200Bfrank");
    expect(markdown).toContain("tool note @\u200Boscar");
    expect(markdown).toContain('const at = "@carol";');
    expect(markdown).toContain("Inline `@dave` stays");
    expect(markdown).not.toContain("@alice");
    expect(markdown).not.toContain("@frank");
    expect(markdown).not.toContain("@oscar");

    expect(json.summary.oneLine).toBe("Ping @\u200Balice now");
    expect(json.walkthrough.files[0]?.purpose).toBe("Pings @\u200Bbob in purpose");
    expect(json.walkthrough.risks).toEqual(["tool note @\u200Boscar"]);
    expect(json.walkthrough.assessment).toEqual(["Change: ping @\u200Bcharlie"]);
    expect(json.findings[0]?.title).toBe("Ping @\u200Balice in title");
    expect(json.findings[0]?.body).toContain("@\u200Bbob");
    expect(json.findings[0]?.evidence).toBe("model: cross-file read by @\u200Bfrank");
    expect(json.findings[0]?.suggestion?.replacement).toBe('const value = "@grace";');
    expect(json.walkthrough.diagram).toBe("sequenceDiagram\n  A->>B: @diagram");
    // The in-memory report is not mutated by serialising a safe copy.
    expect(report.summary.oneLine).toBe("Ping @alice now");
  });

  test("walkthrough comment neutralises summary, assessment, files, risks, extras and warnings", () => {
    const report = mentionReport();
    const extra: Finding = {
      ...mentionFinding,
      id: findingId("src/a.ts", "style/extra", "Extra ping @heidi"),
      rule: "style/extra",
      severity: "minor",
      title: "Extra ping @heidi",
      body: "Extra body @ivan with `@judy`.",
    };
    const failure: Finding = {
      ...extra,
      id: findingId("src/a.ts", "style/fail", "Fail @kate"),
      title: "Fail @kate",
      body: "Fail body @leo",
    };

    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: [extra],
      inlineFailures: [failure],
      warnings: ["Warn @mallory"],
    });

    expect(body).toContain("Ping @\u200Balice now");
    expect(body).toContain("**Change:** ping @\u200Bcharlie");
    expect(body).toContain("Pings @\u200Bbob in purpose");
    expect(body).toContain("tool note @\u200Boscar");
    expect(body).toContain("Extra ping @\u200Bheidi");
    expect(body).toContain("Extra body @\u200Bivan with &#96;@judy&#96;.");
    expect(body).toContain("Fail @\u200Bkate");
    expect(body).toContain("Fail body @\u200Bleo");
    expect(body).toContain("Warn @\u200Bmallory");
    expect(body).not.toContain("@alice");
    expect(body).not.toContain("@heidi");
    expect(body).not.toContain("@mallory");
    expect(body).toContain("A->>B: @diagram");
  });

  test("describe body and sections neutralise prose but leave the mermaid diagram", () => {
    const content = {
      why: "Why @alice",
      whatChanged: ["Changed @bob", "Use `@code`"],
      diagram: "flowchart LR\n  A[@diagram] --> B",
      risk: "Risk @charlie",
      rollback: "Rollback @dave",
    };
    const parsed = parseDescribeContent(JSON.stringify(content));
    const body = renderDescribeBody(content);
    const parsedBody = renderDescribeBody(parsed);

    expect(parsed.why).toBe("Why @\u200Balice");
    expect(parsed.whatChanged).toEqual(["Changed @\u200Bbob", "Use `@code`"]);
    expect(parsed.risk).toBe("Risk @\u200Bcharlie");
    expect(parsed.rollback).toBe("Rollback @\u200Bdave");
    expect(parsed.diagram).toBe(content.diagram);
    for (const rendered of [body, parsedBody]) {
      expect(rendered).toContain("Why @\u200Balice");
      expect(rendered).toContain("- Changed @\u200Bbob");
      expect(rendered).toContain("- Use `@code`");
      expect(rendered).toContain("**Risk.** Risk @\u200Bcharlie");
      expect(rendered).toContain("**Rollback.** Rollback @\u200Bdave");
      expect(rendered).toContain("A[@diagram] --> B");
      expect(rendered).not.toContain("@alice");
      expect(rendered).not.toContain("@charlie");
    }
    expect(cleanAnswer("ping @alice in `@code`")).toBe("ping @\u200Balice in `@code`");
  });

  test("failure comments neutralise mentions in the error message", () => {
    const body = renderFailureComment({
      headSha: "a".repeat(40),
      message: "model: ping @alice",
    });

    expect(body).toContain("model: ping @\u200Balice");
    expect(body).not.toContain("@alice");
    expect(body).toContain("`@shadow review`");
  });
});

describe("failure stage classification", () => {
  test("model-output and describe-output errors are stage model", () => {
    expect(classifyFailure(new ModelOutputError("model output findings must be an array"))).toEqual({
      stage: "model",
      message: "model output findings must be an array",
    });
    expect(classifyFailure(new DescribeOutputError("describe output must be a JSON object"))).toEqual({
      stage: "model",
      message: "describe output must be a JSON object",
    });
    expect(classifyFailure(new Error("something else")).stage).toBe("github");
  });
});
