import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RepoContext } from "../src/context.ts";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import type { ModelRequest } from "../src/model.ts";
import {
  buildUserPrompt,
  buildVerifyPrompt,
  redactRepoContextSecrets,
  redactSecretLines,
  redactSecretLinesWithReport,
} from "../src/prompt.ts";
import type { Finding } from "../src/report.ts";
import { renderWalkthrough } from "../src/report.ts";
import { reviewLocal } from "../src/review.ts";
import { commitAll, git, makeRepo } from "./helpers/repo.ts";

/**
 * Issue #57: the deterministic pattern backstop catches high-confidence
 * credential shapes even when gitleaks emits no finding. All fake values are
 * assembled at runtime and never committed as literal token-shaped strings.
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

function fakeGithubToken(): string {
  return ["ghp", "a".repeat(36)].join("_");
}

function fakeGithubPat(): string {
  return ["github_pat", "a".repeat(24)].join("_");
}

function fakeAwsKey(): string {
  return ["AKIA", "A".repeat(16)].join("");
}

function fakeSlackToken(): string {
  return ["xoxb", "1234567890"].join("-");
}

function fakeOpenAiKey(): string {
  return ["sk", "a".repeat(24)].join("-");
}

function diffFile(content: string, ranges: DiffFile["ranges"]): DiffFile {
  return {
    path: "src/config.ts",
    status: "modified",
    additions: content.split("\n").length - 1,
    deletions: 0,
    content,
    ranges,
    truncated: false,
    keptLines: ranges.reduce((total, range) => total + range.end - range.start + 1, 0),
    totalLines: ranges.reduce((total, range) => total + range.end - range.start + 1, 0),
  };
}

function gitleaksFinding(line: number, rule = "gitleaks/github-pat"): Finding {
  return {
    id: "sec12345",
    rule,
    severity: "blocker",
    category: "security",
    path: "src/config.ts",
    line,
    side: "RIGHT",
    title: "Potential secret",
    body: "gitleaks matched a secret.",
    evidence: "gitleaks github-pat",
    confidence: "high",
  };
}

function emptyReview(): string {
  return JSON.stringify({
    summary: { oneLine: "No issues." },
    walkthrough: { files: [], diagram: "", assessment: [] },
    findings: [],
  });
}

function capturedModel(): {
  prompts: ModelRequest[];
  client: { complete: (request: ModelRequest) => Promise<{
    content: string;
    usage: { inputTokens: number; outputTokens: number };
    model: string;
    attempts: number;
  }> };
} {
  const prompts: ModelRequest[] = [];
  return {
    prompts,
    client: {
      async complete(request) {
        prompts.push(request);
        return {
          content: emptyReview(),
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

function secretFixture(token = fakeGithubToken()): { root: string; home: string } {
  const root = makeRepo();
  roots.push(root);
  write(root, "src/config.ts", 'export const name = "demo";\nexport const port = 1234;\n');
  commitAll(root, "base");
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  write(
    root,
    "src/config.ts",
    `export const name = "demo";\n  const token = "${token}";\nexport const port = 1234;\n`,
  );
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  return { root, home };
}

describe("secret redaction pattern backstop — issue #57", () => {
  test("redacts each supported high-confidence shape and keeps line count/ranges", () => {
    const shapes: Array<{ token: string; label: string }> = [
      { token: fakeGithubToken(), label: "github-token" },
      { token: fakeGithubPat(), label: "github-pat" },
      { token: fakeAwsKey(), label: "aws-access-key" },
      { token: fakeSlackToken(), label: "slack-token" },
      { token: fakeOpenAiKey(), label: "openai-key" },
    ];
    for (const shape of shapes) {
      const content = `const before = 1;\n  const token = "${shape.token}";\nconst after = 2;\n`;
      const file = diffFile(content, [{ start: 2, end: 2 }]);
      const result = redactSecretLinesWithReport([file], []);

      expect(result.backstopLines).toBe(1);
      expect(result.files[0]?.content).toBe(
        `const before = 1;\n  [REDACTED:pattern/${shape.label}]\nconst after = 2;\n`,
      );
      expect(result.files[0]?.content).not.toContain(shape.token);
      expect(result.files[0]?.ranges).toEqual(file.ranges);
      expect(result.files[0]?.content.split("\n")).toHaveLength(content.split("\n").length);
    }
  });

  test("redacts a whole PEM private-key block across lines", () => {
    const begin = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const end = ["-----END", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const body = "A".repeat(48);
    const content = `const before = 1;\n${begin}\n${body}\n${end}\nconst after = 2;\n`;
    const file = diffFile(content, [{ start: 2, end: 4 }]);
    const result = redactSecretLinesWithReport([file], []);

    expect(result.backstopLines).toBe(3);
    expect(result.files[0]?.content).toBe(
      [
        "const before = 1;",
        "[REDACTED:pattern/private-key]",
        "[REDACTED:pattern/private-key]",
        "[REDACTED:pattern/private-key]",
        "const after = 2;",
        "",
      ].join("\n"),
    );
    expect(result.files[0]?.ranges).toEqual(file.ranges);
  });

  test("an unterminated PEM block redacts base64 body lines but stops before unrelated code", () => {
    const begin = ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" ");
    const longBody = "A".repeat(48);
    const shortBody = "B".repeat(24);
    const content = `${begin}\n${longBody}\n${shortBody}\nconst after = 2;\n`;
    const file = diffFile(content, [{ start: 1, end: 4 }]);
    const result = redactSecretLinesWithReport([file], []);

    expect(result.backstopLines).toBe(3);
    expect(result.files[0]?.content).toBe(
      [
        "[REDACTED:pattern/private-key]",
        "[REDACTED:pattern/private-key]",
        "[REDACTED:pattern/private-key]",
        "const after = 2;",
        "",
      ].join("\n"),
    );
    expect(result.files[0]?.ranges).toEqual(file.ranges);

    const deleted: DiffFile = {
      ...diffFile("", [{ start: 1, end: 1 }]),
      ranges: [],
      removedLines: [
        { line: 1, text: begin },
        { line: 2, text: longBody },
        { line: 3, text: shortBody },
        { line: 4, text: "const after = 2;" },
      ],
    };
    const removed = redactSecretLines([deleted], []);
    expect(removed[0]?.removedLines).toEqual([
      { line: 1, text: "[REDACTED:removed-secret]" },
      { line: 2, text: "[REDACTED:removed-secret]" },
      { line: 3, text: "[REDACTED:removed-secret]" },
      { line: 4, text: "const after = 2;" },
    ]);
  });

  test("a gitleaks-mapped finding keeps its rule-accurate label and is not counted as backstop", () => {
    const token = fakeGithubToken();
    const file = diffFile(`  const token = "${token}";\n`, [{ start: 1, end: 1 }]);
    const result = redactSecretLinesWithReport([file], [gitleaksFinding(1)]);

    expect(result.backstopLines).toBe(0);
    expect(result.files[0]?.content).toBe("  [REDACTED:gitleaks/github-pat]\n");
    expect(result.files[0]?.ranges).toEqual(file.ranges);
  });

  test("out-of-range gitleaks findings match content deterministically or record a miss", () => {
    const token = fakeGithubToken();
    const matching = diffFile(`  const token = "${token}";\n`, [{ start: 1, end: 1 }]);
    const matched = redactSecretLinesWithReport([matching], [gitleaksFinding(99)]);

    // The out-of-range finding is a count-only miss; the pattern layer still
    // redacts the token independently instead of guessing a target line.
    expect(matched.missedFindings).toBe(1);
    expect(matched.backstopLines).toBe(1);
    expect(matched.files[0]?.content).toBe("  [REDACTED:pattern/github-token]\n");
    expect(matched.files[0]?.content).not.toContain(token);

    const safe = diffFile("const value = 1;\n", [{ start: 1, end: 1 }]);
    const missed = redactSecretLinesWithReport([safe], [gitleaksFinding(99)]);
    expect(missed.missedFindings).toBe(1);
    expect(missed.files[0]?.content).toBe(safe.content);

    const empty = diffFile("", [{ start: 1, end: 1 }]);
    const emptyMiss = redactSecretLinesWithReport([empty], [gitleaksFinding(1)]);
    expect(emptyMiss.missedFindings).toBe(1);
    expect(emptyMiss.files[0]?.content).toBe("");
  });

  test("a token split across source lines is documented as outside the line backstop", () => {
    const first = ["ghp", "a".repeat(5)].join("_");
    const second = "a".repeat(31);
    const content = `const prefix = "${first}";\nconst rest = "${second}";\n`;
    const result = redactSecretLines([diffFile(content, [{ start: 1, end: 2 }])], []);

    // The backstop is line-oriented by contract; the comment above
    // BACKSTOP_PATTERNS documents that split credentials are not joined/guessed.
    expect(result[0]?.content).toBe(content);
  });

  test("a prompt without any gitleaks finding never contains the pattern-matched token", () => {
    const token = fakeGithubToken();
    const file = diffFile(
      `export const name = "demo";\n  const token = "${token}";\nexport const port = 1234;\n`,
      [{ start: 2, end: 2 }],
    );
    const prompt = buildUserPrompt({
      files: [file],
      skipped: [],
      truncated: [],
      toolFindings: [],
      toolNotes: [],
      instructions: "",
      maxFindings: 20,
    });

    expect(prompt).not.toContain(token);
    expect(prompt).toContain("2 +   [REDACTED:pattern/github-token]");
    expect(prompt).toContain("1   export const name");
    expect(prompt).toContain("3   export const port");
  });

  test("the review prompt, walkthrough note, context excerpt and verifier prompt are all covered", async () => {
    const token = fakeGithubToken();
    const { root, home } = secretFixture(token);
    const captured = capturedModel();
    const config = toolsOffConfig(root, home);

    const review = await reviewLocal({
      cwd: root,
      config,
      modelClient: captured.client,
      format: "json",
    });

    const prompt = captured.prompts[0]?.user ?? "";
    expect(prompt).not.toContain(token);
    expect(prompt).toContain("[REDACTED:pattern/github-token]");
    const risks = review.report.walkthrough.risks.join("\n");
    expect(risks).toContain("secret redaction backstop: 1 line redacted");
    expect(risks).not.toContain(token);
    const walkthrough = renderWalkthrough(review.report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
    });
    expect(walkthrough).toContain("secret redaction backstop: 1 line redacted");
    expect(walkthrough).not.toContain(token);

    // Context excerpts are redacted directly (and counted by the pipeline).
    const context: RepoContext = {
      excerpts: [
        {
          path: "src/lib.ts",
          reason: "import",
          detail: "imported by src/config.ts",
          start: 1,
          end: 2,
          content: `export const helper = "${token}";\nexport const other = 1;`,
        },
      ],
      lines: 2,
      estimatedTokens: 20,
      latencyMs: 0,
      greps: 0,
      dropped: [],
    };
    const redactedContext = redactRepoContextSecrets(context);
    expect(redactedContext.backstopLines).toBe(1);
    expect(redactedContext.context.excerpts[0]?.content).not.toContain(token);
    const contextPrompt = buildUserPrompt({
      files: [diffFile("export const name = 'demo';\n", [{ start: 1, end: 1 }])],
      skipped: [],
      truncated: [],
      toolFindings: [],
      toolNotes: [],
      instructions: "",
      maxFindings: 20,
      context,
    });
    expect(contextPrompt).not.toContain(token);
    expect(contextPrompt).toContain("[REDACTED:pattern/github-token]");

    // The verifier prompt receives the redacted diff and never the token.
    const candidate = gitleaksFinding(1);
    const verifyPrompt = buildVerifyPrompt({
      candidates: [candidate],
      files: [
        diffFile(`  const token = "${token}";\nexport const port = 1234;\n`, [
          { start: 1, end: 1 },
        ]),
      ],
      toolFindings: [],
    });
    expect(verifyPrompt).not.toContain(token);
    expect(verifyPrompt).toContain("[REDACTED:pattern/github-token]");
  });

  test("a secret in a repo-context excerpt is redacted and counted in the review", async () => {
    const token = fakeGithubToken();
    const root = makeRepo();
    roots.push(root);
    write(root, "src/lib.ts", `export const helper = () => 1;\nexport const token = "${token}";\n`);
    write(root, "src/config.ts", "export const port = 1234;\n");
    commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
    write(root, "src/config.ts", 'import { helper } from "./lib";\nexport const app = helper();\n');
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    const config = toolsOffConfig(root, home);
    config.review.context = "auto";
    const captured = capturedModel();

    const review = await reviewLocal({
      cwd: root,
      config,
      modelClient: captured.client,
      format: "json",
    });

    const prompt = captured.prompts[0]?.user ?? "";
    expect(prompt).not.toContain(token);
    expect(prompt).toContain("<repo_context>");
    expect(prompt).toContain("[REDACTED:pattern/github-token]");
    expect(review.report.walkthrough.risks.join("\n")).toContain(
      "secret redaction backstop: 1 line redacted",
    );
  });
});
