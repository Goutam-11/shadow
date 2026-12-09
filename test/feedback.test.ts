import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { run } from "../src/cli.ts";
import { commitAll, git, makeRepo } from "./helpers/repo.ts";
import type { ModelClient, ModelRequest } from "../src/model.ts";
import type { ReviewReport } from "../src/report.ts";

/**
 * P5 (#25): explicit `.review.yml` feedback, enforced deterministically. The
 * only state is config plus git; these tests never look for a hidden marker.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FeedbackFixture {
  root: string;
  /** Commit whose `src/app.ts` content is the version currently on disk. */
  sha: string;
  home: string;
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function fixture(configure: (sha: string) => string): FeedbackFixture {
  const root = makeRepo();
  roots.push(root);

  write(root, "src/app.ts", "export const value = 1;\n");
  commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  write(root, "src/app.ts", "export const value = 2;\n");
  const sha = commitAll(root, "head");

  // The config commit does not touch src/app.ts, so its content is still `sha`'s.
  write(root, ".review.yml", configure(sha));
  commitAll(root, "config");

  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, sha, home };
}

function feedbackYaml(sha: string | undefined, rule?: string): string {
  return [
    "feedback:",
    '  - path: "src/app.ts"',
    ...(rule === undefined ? [] : [`    rule: "${rule}"`]),
    '    reason: "Intentional for this path."',
    ...(sha === undefined ? [] : [`    sha: ${sha}`]),
    "",
  ].join("\n");
}

interface CapturedClient {
  client: ModelClient;
  prompts: ModelRequest[];
}

function modelClient(rule = "logic/ordering"): CapturedClient {
  const prompts: ModelRequest[] = [];
  const content = JSON.stringify({
    summary: { oneLine: "One finding." },
    walkthrough: { files: [], diagram: "flowchart TD\n  A --> B", assessment: [] },
    findings: [
      {
        rule,
        severity: "nit",
        category: "maintainability",
        path: "src/app.ts",
        line: 1,
        side: "RIGHT",
        title: "Value is hard-coded",
        body: "Read it from configuration instead.",
        evidence: "test fixture",
        confidence: "high",
      },
    ],
  });
  return {
    prompts,
    client: {
      async complete(request) {
        prompts.push(request);
        return {
          content,
          usage: { inputTokens: 10, outputTokens: 10 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

async function review(target: FeedbackFixture, rule?: string) {
  const captured = modelClient(rule);
  const result = await run(["review", "--format", "json"], {
    cwd: target.root,
    home: target.home,
    modelClient: captured.client,
    toolPaths: {},
  });
  expect(result.code).toBe(0);
  return { report: JSON.parse(result.out) as ReviewReport, prompts: captured.prompts };
}

describe("explicit feedback dismissals", () => {
  test("a dismissed finding is suppressed while the path is unchanged", async () => {
    const target = fixture((sha) => feedbackYaml(sha, "logic/ordering"));

    const { report, prompts } = await review(target);

    expect(report.findings).toEqual([]);
    expect(report.summary.counts).toEqual({ blocker: 0, major: 0, minor: 0, nit: 0 });
    expect(report.walkthrough.risks).toContain(
      "1 finding(s) suppressed by .review.yml feedback",
    );

    // The active entry is passed to the model as fenced, untrusted context.
    const prompt = prompts[0]?.user ?? "";
    expect(prompt).toContain("<dismissed>");
    expect(prompt).toContain('path="src/app.ts"');
    expect(prompt).toContain("Intentional for this path.");
    expect(prompt).toContain("</dismissed>");
  });

  test("a change to the same path after the recorded sha re-opens the finding", async () => {
    const target = fixture((sha) => feedbackYaml(sha, "logic/ordering"));
    write(target.root, "src/app.ts", "export const value = 3;\n");

    const { report, prompts } = await review(target);

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.rule).toBe("logic/ordering");
    expect(report.walkthrough.risks).toContain(
      "1 feedback entry re-opened by a code change since the recorded sha",
    );
    expect(prompts[0]?.user ?? "").not.toContain("<dismissed>");
  });

  test("a rule-scoped entry does not suppress a different rule on the same path", async () => {
    const target = fixture((sha) => feedbackYaml(sha, "style/naming"));

    const { report } = await review(target, "logic/ordering");

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.rule).toBe("logic/ordering");
    expect(report.walkthrough.risks).not.toContain(
      "1 finding(s) suppressed by .review.yml feedback",
    );
  });

  test("an entry without a sha is permanent until it is removed", async () => {
    const target = fixture(() => feedbackYaml(undefined));
    write(target.root, "src/app.ts", "export const value = 3;\n");

    const { report } = await review(target);

    expect(report.findings).toEqual([]);
    expect(report.walkthrough.risks).toContain(
      "1 finding(s) suppressed by .review.yml feedback",
    );
  });

  test("an unknown recorded sha is reported and never silently dismisses", async () => {
    const target = fixture(() => feedbackYaml("deadbeef"));

    const { report } = await review(target);

    expect(report.findings).toHaveLength(1);
    expect(report.walkthrough.risks).toContain(
      "1 feedback entry ignored: the recorded sha is not in this clone",
    );
  });
});
