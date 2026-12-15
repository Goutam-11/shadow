import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { ModelRequest } from "../src/model.ts";
import { reviewLocal } from "../src/review.ts";
import { commitAll, git, makeRepo } from "./helpers/repo.ts";

/**
 * Issue #42 end-to-end: the prompt handed to the model must not contain a
 * gitleaks-matched secret, while the gitleaks finding still reaches the
 * report. Uses the real gitleaks binary when it is installed; no network.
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

function findGitleaks(): string | undefined {
  const repoRoot = join(import.meta.dir, "..");
  const local = join(repoRoot, ".shadow", "tools", "gitleaks");
  if (existsSync(local)) return local;
  return Bun.which("gitleaks") ?? undefined;
}

const gitleaksPath = findGitleaks();
const gitleaksTest = gitleaksPath === undefined ? test.skip : test;
const fakeToken = "ghp_123456789012345678901234567890123456";

function secretFixture(): { root: string; home: string } {
  const root = makeRepo();
  roots.push(root);
  write(root, "src/config.ts", 'export const name = "demo";\nexport const port = 1234;\n');
  commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  write(
    root,
    "src/config.ts",
    `export const name = "demo";\n  const token = "${fakeToken}";\nexport const port = 1234;\n`,
  );
  // Untracked env files must be skipped even before the redaction layer.
  write(root, ".env", "SECRET=not-for-the-prompt\n");
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home };
}

function configFor(root: string, home: string) {
  const config = loadConfig({ cwd: root, home }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.osv = "off";
  config.tools.tests = "off";
  config.tools.gitleaks = "on";
  return config;
}

interface Captured {
  client: {
    complete: (request: ModelRequest) => Promise<{
      content: string;
      usage: { inputTokens: number; outputTokens: number };
      model: string;
      attempts: number;
    }>;
  };
  prompts: ModelRequest[];
}

function capturedModel(): Captured {
  const prompts: ModelRequest[] = [];
  return {
    prompts,
    client: {
      async complete(request) {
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

describe("prompt hygiene — issue #42", () => {
  gitleaksTest("the model prompt never contains the secret; the finding survives", async () => {
    if (gitleaksPath === undefined) return;
    const { root, home } = secretFixture();
    const captured = capturedModel();

    const review = await reviewLocal({
      cwd: root,
      config: configFor(root, home),
      modelClient: captured.client,
      format: "json",
      toolPaths: { gitleaks: gitleaksPath },
    });

    const prompt = captured.prompts[0]?.user ?? "";
    expect(prompt).not.toContain(fakeToken);
    expect(prompt).not.toContain("not-for-the-prompt");
    expect(prompt).toContain("[REDACTED:gitleaks/github-pat]");
    expect(prompt).toContain("2 +   [REDACTED:gitleaks/github-pat]");
    // Line numbers and changed anchors stay stable.
    expect(prompt).toContain("1   export const name");
    expect(prompt).toContain("3   export const port");
    expect(prompt).toContain("gitleaks/github-pat src/config.ts:2");

    const finding = review.report.findings.find(
      (candidate) => candidate.rule === "gitleaks/github-pat",
    );
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/config.ts");
    expect(finding?.line).toBe(2);
    expect(finding?.severity).toBe("blocker");
    expect(review.report.diff.filesSkipped).toContainEqual({ path: ".env", reason: "env" });
  });

  gitleaksTest("suppressing the gitleaks finding does not re-expose the secret", async () => {
    if (gitleaksPath === undefined) return;
    const { root, home } = secretFixture();
    const captured = capturedModel();

    const review = await reviewLocal({
      cwd: root,
      config: configFor(root, home),
      modelClient: captured.client,
      format: "json",
      toolPaths: { gitleaks: gitleaksPath },
      suppress: ["gitleaks/github-pat"],
    });

    const prompt = captured.prompts[0]?.user ?? "";
    expect(prompt).not.toContain(fakeToken);
    expect(prompt).toContain("[REDACTED:gitleaks/github-pat]");
    expect(review.report.findings.some((finding) => finding.rule === "gitleaks/github-pat")).toBe(
      false,
    );
  });
});
