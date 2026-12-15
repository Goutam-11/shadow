import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../../src/config.ts";
import type { ModelRequest } from "../../src/model.ts";
import { reviewLocal } from "../../src/review.ts";
import { commitAll, git, makeRepo } from "../helpers/repo.ts";

/**
 * Issue #46: a deletion-only diff must reach the model's <diff> block with the
 * removed old-side line, while findings still anchor to new-side changed lines.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function deletionRepo(): { root: string; home: string } {
  const root = makeRepo();
  roots.push(root);
  const home = mkdtempSync(join(tmpdir(), "shadow-deleted-home-"));
  roots.push(home);
  write(
    root,
    "src/auth.ts",
    [
      "export function name(user: { name: string } | null): string {",
      '  if (!user) return "unknown";',
      "  return user.name;",
      "}",
      "",
    ].join("\n"),
  );
  const base = commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", base]);
  write(
    root,
    "src/auth.ts",
    [
      "export function name(user: { name: string } | null): string {",
      "  return user.name;",
      "}",
      "",
    ].join("\n"),
  );
  return { root, home };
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

function scriptedModel(findings: unknown[]) {
  const prompts: ModelRequest[] = [];
  return {
    prompts,
    client: {
      async complete(request: ModelRequest) {
        prompts.push(request);
        return {
          content: JSON.stringify({
            summary: { oneLine: "The null check was removed." },
            walkthrough: { files: [], diagram: "", assessment: [] },
            findings,
          }),
          usage: { inputTokens: 10, outputTokens: 10 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

describe("deletion-only diff — issue #46", () => {
  test("the removed old-side line is visible in the captured prompt", async () => {
    const { root, home } = deletionRepo();
    const model = scriptedModel([]);

    const review = await reviewLocal({
      cwd: root,
      config: toolsOffConfig(root, home),
      modelClient: model.client,
      format: "json",
      baseRef: "origin/main",
    });

    expect(review.report.diff.filesReviewed).toBe(1);
    const prompt = model.prompts[0]?.user ?? "";
    expect(prompt).toContain("__removed old-file lines (old line numbers, marked -)__");
    expect(prompt).toContain('2 -   if (!user) return "unknown";');
    expect(prompt).toContain("__new file lines (changed lines marked +)__");
  });

  test("a finding on the removed old line is still dropped, not anchored", async () => {
    const { root, home } = deletionRepo();
    const model = scriptedModel([
      {
        rule: "security/null-check",
        severity: "blocker",
        category: "security",
        path: "src/auth.ts",
        line: 2,
        side: "LEFT",
        title: "The null check was removed",
        body: "Removing the check dereferences a possibly null user.",
        evidence: "model: deleted line",
        confidence: "high",
      },
    ]);

    const review = await reviewLocal({
      cwd: root,
      config: toolsOffConfig(root, home),
      modelClient: model.client,
      format: "json",
      baseRef: "origin/main",
    });

    expect(review.report.findings).toEqual([]);
    expect(review.report.summary.oneLine).toContain("removed");
  });
});
