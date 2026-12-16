import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAction } from "../src/action.ts";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import type { PullRequestInfo } from "../src/github.ts";
import type { ModelClient } from "../src/model.ts";
import { buildUserPrompt, buildVerifyPrompt, MAX_PROMPT_TOOL_FINDINGS } from "../src/prompt.ts";
import {
  MAX_WALKTHROUGH_CHARS,
  MAX_WALKTHROUGH_FINDINGS,
  WALKTHROUGH_TRUNCATED,
  renderWalkthrough,
  type Finding,
  type ReviewReport,
} from "../src/report.ts";
import {
  MAX_TOOL_FINDINGS_PER_TOOL,
  MAX_TOOL_FINDINGS_TOTAL,
  TOOL_PINS,
  runTools,
} from "../src/tools.ts";
import { ToolEvidenceCaps } from "../src/tools/runner.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";
import { commitAll, git, makeRepo } from "./helpers/repo.ts";

/**
 * Issue #47: bound deterministic tool evidence and ship shadow's Semgrep rules
 * to consumers. The tools are fake executables so the caps, dedupe and overflow
 * notes are deterministic; the workflow fallback copies a real temp rules file.
 */

const roots: string[] = [];

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "shadow-tool-evidence-"));
  roots.push(dir);
  return dir;
}

function write(path: string, content: string, mode?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
}

function command(root: string, name: string, lines: string[]): string {
  const path = join(root, name);
  write(path, `${lines.join("\n")}\n`, 0o755);
  return path;
}

function diffFile(path: string, lines: number): DiffFile {
  const content = Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join("\n");
  return {
    path,
    status: "modified",
    additions: lines,
    deletions: 0,
    content: `${content}\n`,
    ranges: [{ start: 1, end: lines }],
    truncated: false,
    keptLines: lines,
    totalLines: lines,
  };
}

function configOff(root: string) {
  const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.gitleaks = "off";
  config.tools.osv = "off";
  return config;
}

function semgrepResult(root: string, index: number, overrides: Record<string, unknown> = {}) {
  return {
    check_id: `shadow.test-${index}`,
    path: join(root, "src", "app.ts"),
    start: { line: index + 1 },
    extra: {
      message: `semgrep message ${index}`,
      severity: "WARNING",
      metadata: { category: "maintainability" },
    },
    ...overrides,
  };
}

function fakeSemgrep(root: string, results: unknown[], version = TOOL_PINS.semgrep): string {
  const resultsPath = join(root, "semgrep-results.json");
  writeFileSync(resultsPath, JSON.stringify({ results }));
  return command(root, "fake-semgrep", [
    "#!/bin/bash",
    `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi`,
    `cat '${resultsPath}'`,
  ]);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("tool finding caps", () => {
  test("300 findings from one tool become 20 with a visible overflow count and rules source", () => {
    const root = scratch();
    write(join(root, ".semgrep.yml"), "rules: []\n");
    write(join(root, "shadow-source.yml"), "rules: []\n");
    const results = Array.from({ length: 300 }, (_, index) => semgrepResult(root, index));
    const config = configOff(root);
    config.tools.semgrep = "on";

    const result = runTools({
      cwd: root,
      files: [diffFile("src/app.ts", 300)],
      config,
      paths: { semgrep: fakeSemgrep(root, results) },
      env: {
        ...process.env,
        SHADOW_SEMGREP_FALLBACK: "true",
        SHADOW_SEMGREP_SOURCE: join(root, "shadow-source.yml"),
      },
    });

    expect(result.findings).toHaveLength(MAX_TOOL_FINDINGS_PER_TOOL);
    const outcome = result.outcomes.find((item) => item.name === "semgrep");
    expect(outcome?.status).toBe("ok");
    expect(outcome?.findings).toBe(MAX_TOOL_FINDINGS_PER_TOOL);
    expect(outcome?.detail).toContain("20 finding(s)");
    expect(outcome?.detail).toContain(
      `${300 - MAX_TOOL_FINDINGS_PER_TOOL} over cap`,
    );
    expect(outcome?.detail).toContain("using shadow's rules (no target config)");
    expect(result.notes.some((note) => note.includes("semgrep") && note.includes("280 over cap"))).toBe(
      true,
    );
  });

  test("the shadow-rules label requires the local rules to match the shadow source", () => {
    const root = scratch();
    write(join(root, ".semgrep.yml"), "target rules\n");
    write(join(root, "shadow-source.yml"), "shadow rules\n");
    const config = configOff(root);
    config.tools.semgrep = "on";

    const result = runTools({
      cwd: root,
      files: [diffFile("src/app.ts", 10)],
      config,
      paths: { semgrep: fakeSemgrep(root, [semgrepResult(root, 0)]) },
      env: {
        ...process.env,
        SHADOW_SEMGREP_FALLBACK: "true",
        SHADOW_SEMGREP_SOURCE: join(root, "shadow-source.yml"),
      },
    });

    expect(result.outcomes.find((item) => item.name === "semgrep")?.detail).not.toContain(
      "using shadow's rules",
    );
  });

  test("duplicate rule/path/line matches are counted and skipped", () => {
    const root = scratch();
    write(join(root, ".semgrep.yml"), "rules: []\n");
    const duplicate = semgrepResult(root, 0, { check_id: "shadow.duplicate", start: { line: 1 } });
    const results = [duplicate, { ...duplicate }, semgrepResult(root, 2, { start: { line: 2 } })];
    const config = configOff(root);
    config.tools.semgrep = "on";

    const result = runTools({
      cwd: root,
      files: [diffFile("src/app.ts", 10)],
      config,
      paths: { semgrep: fakeSemgrep(root, results) },
    });

    expect(result.findings).toHaveLength(2);
    const outcome = result.outcomes.find((item) => item.name === "semgrep");
    expect(outcome?.findings).toBe(2);
    expect(outcome?.detail).toContain("1 duplicate skipped");
  });

  test("the total cap is 50 across tools and names the overflowing tool", () => {
    const root = scratch();
    write(join(root, "package.json"), '{"name":"fixture","type":"module"}\n');
    write(join(root, "eslint.config.js"), "export default [];\n");
    write(join(root, ".semgrep.yml"), "rules: []\n");
    write(join(root, "src/app.ts"), "export const app = 1;\n");

    const tsc = command(root, "fake-tsc", [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then echo "Version ${TOOL_PINS.tsc}"; exit 0; fi`,
      "exit 0",
    ]);
    const eslintResults = [
      {
        filePath: join(root, "src/app.ts"),
        messages: Array.from({ length: 20 }, (_, index) => ({
          ruleId: `rule-${index}`,
          severity: 2,
          line: index + 1,
          message: `lint message ${index}`,
        })),
      },
    ];
    const eslintResultsPath = join(root, "eslint-results.json");
    writeFileSync(eslintResultsPath, JSON.stringify(eslintResults));
    const eslint = command(root, "fake-eslint", [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then echo "v${TOOL_PINS.eslint}"; exit 0; fi`,
      `cat '${eslintResultsPath}'`,
    ]);
    const semgrep = fakeSemgrep(
      root,
      Array.from({ length: 20 }, (_, index) => semgrepResult(root, index)),
    );
    const gitleaksResults = Array.from({ length: 20 }, (_, index) => ({
      File: join(root, "src/app.ts"),
      StartLine: index + 1,
      RuleID: `test-${index}`,
      Description: `secret ${index}`,
    }));
    const gitleaksResultsPath = join(root, "gitleaks-results.json");
    writeFileSync(gitleaksResultsPath, JSON.stringify(gitleaksResults));
    const gitleaks = command(root, "fake-gitleaks", [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then echo "${TOOL_PINS.gitleaks}"; exit 0; fi`,
      `cat '${gitleaksResultsPath}'`,
    ]);

    const config = configOff(root);
    config.tools.eslint = "on";
    config.tools.semgrep = "on";
    config.tools.gitleaks = "on";

    const result = runTools({
      cwd: root,
      files: [diffFile("src/app.ts", 20)],
      config,
      paths: { tsc, eslint, semgrep, gitleaks },
    });

    expect(result.findings).toHaveLength(MAX_TOOL_FINDINGS_TOTAL);
    expect(result.outcomes.find((item) => item.name === "tsc")?.detail).toBe("clean");
    expect(result.outcomes.find((item) => item.name === "eslint")?.findings).toBe(20);
    expect(result.outcomes.find((item) => item.name === "semgrep")?.findings).toBe(20);
    const gitleaksOutcome = result.outcomes.find((item) => item.name === "gitleaks");
    expect(gitleaksOutcome?.findings).toBe(10);
    expect(gitleaksOutcome?.detail).toContain("10 over cap");
    expect(result.notes.some((note) => note.includes("gitleaks") && note.includes("10 over cap"))).toBe(
      true,
    );
  });
});

describe("tool evidence caps", () => {
  function cappedFinding(overrides: Partial<Finding> = {}): Finding {
    return {
      id: "f0000000",
      rule: "shared/rule",
      severity: "minor",
      category: "style",
      path: "src/app.ts",
      line: 5,
      side: "RIGHT",
      title: "Shared finding",
      body: "body",
      evidence: "test",
      confidence: "high",
      ...overrides,
    };
  }

  test("cross-tool duplicates collapse and prefer the higher severity", () => {
    const caps = new ToolEvidenceCaps();
    expect(caps.accept("tsc", cappedFinding())).toBe(true);
    expect(
      caps.accept(
        "eslint",
        cappedFinding({ severity: "blocker", category: "security", title: "More severe" }),
      ),
    ).toBe(false);

    expect(caps.findings).toHaveLength(1);
    expect(caps.findings[0]?.severity).toBe("blocker");
    expect(caps.findings[0]?.category).toBe("security");
    expect(caps.consume("eslint", "1 finding(s)")).toBe("1 finding(s); 1 duplicate skipped");
    expect(caps.consume("tsc", "1 finding(s)")).toBe("1 finding(s)");
  });

  test("LEFT and RIGHT anchors with the same rule/path/line are distinct", () => {
    const caps = new ToolEvidenceCaps();
    expect(caps.accept("tsc", cappedFinding({ side: "LEFT" }))).toBe(true);
    expect(caps.accept("eslint", cappedFinding({ side: "RIGHT" }))).toBe(true);
    expect(caps.findings).toHaveLength(2);
  });
});

function syntheticFindings(count: number): Finding[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `f${String(index).padStart(7, "0")}`,
    rule: `tool/rule-${index}`,
    severity: "minor",
    category: "style",
    path: "src/app.ts",
    line: index + 1,
    side: "RIGHT",
    title: `Finding ${index}`,
    body: `body ${index}`,
    evidence: "test",
    confidence: "high",
  }));
}

describe("bounded tool evidence in prompts and the walkthrough", () => {
  test("review and verifier prompts cap 300 tool findings with an omitted count", () => {
    const findings = syntheticFindings(300);
    const prompt = buildUserPrompt({
      files: [],
      skipped: [],
      truncated: [],
      toolFindings: findings,
      toolNotes: [],
      instructions: "",
      maxFindings: 20,
    });
    const verify = buildVerifyPrompt({ candidates: [], files: [], toolFindings: findings });
    const omitted = 300 - MAX_PROMPT_TOOL_FINDINGS;

    for (const text of [prompt, verify]) {
      expect(text.length).toBeLessThan(30_000);
      expect(text).toContain("tool/rule-0 src/app.ts:1 minor: Finding 0");
      expect(text).not.toContain("tool/rule-299");
      expect(text).toContain(`${omitted} more tool findings omitted by the prompt cap`);
    }
  });

  test("a 300-finding walkthrough stays under GitHub's 65,536-character limit", () => {
    const findings = syntheticFindings(300);
    const report: ReviewReport = {
      version: 1,
      tool: { name: "shadow", version: "1.0.1" },
      target: { mode: "local", headSha: "a".repeat(40), baseRef: "main", mergeBase: "b".repeat(40) },
      generatedAt: new Date().toISOString(),
      model: null,
      diff: { filesReviewed: 1, filesSkipped: [], truncated: [] },
      summary: {
        verdict: "comment",
        oneLine: "Lots of findings.",
        effort: 5,
        risk: "moderate",
        counts: { blocker: 0, major: 0, minor: 300, nit: 0 },
      },
      walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", risks: [] },
      findings,
    };
    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: findings,
      inlineFailures: findings.map((finding) => ({ ...finding, body: "x".repeat(500) })),
    });

    expect(body.length).toBeLessThan(65_536);
    expect(body).toContain("300 more findings (not posted inline)");
    expect(body).toContain(
      `${300 - MAX_WALKTHROUGH_FINDINGS} more findings not listed; see the check annotations.`,
    );
    expect(body).toContain(
      `${300 - MAX_WALKTHROUGH_FINDINGS} more inline failures; see the check annotations.`,
    );
    expect(body).not.toContain("Finding 299");
  });

  test("the hard walkthrough cap also covers file tables, assessment, risks and warnings", () => {
    const findings = syntheticFindings(300);
    const report: ReviewReport = {
      version: 1,
      tool: { name: "shadow", version: "1.0.1" },
      target: { mode: "local", headSha: "a".repeat(40), baseRef: "main", mergeBase: "b".repeat(40) },
      generatedAt: new Date().toISOString(),
      model: null,
      diff: { filesReviewed: 300, filesSkipped: [], truncated: [] },
      summary: {
        verdict: "comment",
        oneLine: "Lots of findings.",
        effort: 5,
        risk: "moderate",
        counts: { blocker: 0, major: 0, minor: 300, nit: 0 },
      },
      walkthrough: {
        files: Array.from({ length: 300 }, (_, index) => ({
          path: `src/file-${index}.ts`,
          purpose: "TypeScript source",
          risk: "medium" as const,
        })),
        diagram: "flowchart LR\n  A --> B",
        risks: Array.from({ length: 120 }, (_, index) => `risk ${index} ${"r".repeat(120)}`),
        assessment: Array.from({ length: 8 }, () => `Correctness: ${"a".repeat(400)}`),
      },
      findings,
    };
    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: findings,
      inlineFailures: findings.map((finding) => ({ ...finding, body: "x".repeat(500) })),
      warnings: Array.from({ length: 120 }, (_, index) => `warning ${index} ${"w".repeat(120)}`),
    });

    expect(body.length).toBeLessThan(65_536);
    expect(body.length).toBeLessThanOrEqual(MAX_WALKTHROUGH_CHARS);
    expect(body.startsWith("<!-- shadow:review v1 sha=abc -->")).toBe(true);
    expect(body).toContain(`${WALKTHROUGH_TRUNCATED}; 300 findings on the check`);
    expect((body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect((body.match(/<details>/g) ?? []).length).toBe(
      (body.match(/<\/details>/g) ?? []).length,
    );
  });

  test("a single line longer than the backstop is still hard-capped and well-formed", () => {
    const findings = syntheticFindings(1);
    const report: ReviewReport = {
      version: 1,
      tool: { name: "shadow", version: "1.0.1" },
      target: { mode: "local", headSha: "a".repeat(40), baseRef: "main", mergeBase: "b".repeat(40) },
      generatedAt: new Date().toISOString(),
      model: null,
      diff: { filesReviewed: 1, filesSkipped: [], truncated: [] },
      summary: {
        verdict: "comment",
        oneLine: "One finding.",
        effort: 1,
        risk: "low",
        counts: { blocker: 0, major: 0, minor: 1, nit: 0 },
      },
      walkthrough: {
        files: [{ path: "src/app.ts", purpose: "TypeScript source", risk: "medium" }],
        diagram: "flowchart LR\n  A --> B",
        risks: [`risk ${"x".repeat(100_000)}`],
      },
      findings,
    };
    const body = renderWalkthrough(report, {
      marker: "<!-- shadow:review v1 sha=abc -->",
      extraFindings: findings,
    });

    expect(body.length).toBeLessThanOrEqual(MAX_WALKTHROUGH_CHARS);
    expect(body.length).toBeLessThan(65_536);
    expect(body.startsWith("<!-- shadow:review v1 sha=abc -->")).toBe(true);
    expect(body).toContain(WALKTHROUGH_TRUNCATED);
    expect((body.match(/^```/gm) ?? []).length % 2).toBe(0);
    expect((body.match(/<details>/g) ?? []).length).toBe(
      (body.match(/<\/details>/g) ?? []).length,
    );
  });
});

describe("action-sized tool evidence", () => {
  test("a 300-finding tool run yields a bounded walkthrough and annotation set", async () => {
    const root = makeRepo();
    roots.push(root);
    const temp = scratch();
    write(join(root, ".semgrep.yml"), "rules: []\n");
    write(join(root, "src", "app.ts"), "export const base = 1;\n");
    const baseSha = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", baseSha]);
    write(
      join(root, "src", "app.ts"),
      `${Array.from({ length: 300 }, (_, index) => `export const x${index} = ${index};`).join("\n")}\n`,
    );
    const headSha = commitAll(root, "head");

    const pr: PullRequestInfo = {
      owner: "Goutam-11",
      repo: "shadow",
      number: 47,
      state: "open",
      draft: false,
      title: "feat: tool evidence",
      body: "",
      headSha,
      headRef: "feat/tool-evidence",
      headRepoFullName: "Goutam-11/shadow",
      baseRef: "main",
      baseSha,
      authorLogin: "Goutam-11",
      authorType: "User",
    };
    const payload = {
      action: "opened",
      repository: { full_name: "Goutam-11/shadow" },
      sender: { login: "Goutam-11", type: "User" },
      pull_request: {
        number: 47,
        draft: false,
        title: pr.title,
        body: "",
        labels: [],
        head: {
          sha: headSha,
          ref: "feat/tool-evidence",
          repo: { full_name: "Goutam-11/shadow" },
        },
        base: { ref: "main" },
      },
    };
    const config = configOff(root);
    config.tools.semgrep = "on";
    const fake = new FakeGitHub({
      pr,
      files: [{ path: "src/app.ts", status: "added" }],
    });
    const modelClient: ModelClient = {
      complete: async () => ({
        content: JSON.stringify({
          summary: { oneLine: "No model findings." },
          walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", assessment: [] },
          findings: [],
        }),
        usage: { inputTokens: 10, outputTokens: 1 },
        model: "deepseek-v4.1-flash",
        attempts: 1,
      }),
    };
    const fakeTool = fakeSemgrep(
      temp,
      Array.from({ length: 300 }, (_, index) => semgrepResult(root, index)),
    );
    const previous = process.env.SHADOW_SEMGREP;
    process.env.SHADOW_SEMGREP = fakeTool;
    try {
      const result = await runAction({
        cwd: root,
        eventName: "pull_request",
        payload,
        config,
        client: fake,
        modelClient,
        log: () => {},
      });

      expect(result.code).toBe(0);
      const walkthrough = fake.issueComments[0]?.body ?? "";
      expect(walkthrough.length).toBeLessThan(65_536);
      expect(walkthrough).toContain("280 over cap");
      expect(walkthrough).toContain("20 more findings (not posted inline)");
      expect(fake.annotationCounts().reduce((sum, count) => sum + count, 0)).toBe(20);
      expect(fake.checkRuns[0]?.conclusion).toBe("success");
    } finally {
      if (previous === undefined) delete process.env.SHADOW_SEMGREP;
      else process.env.SHADOW_SEMGREP = previous;
    }
  });
});

interface WorkflowStep {
  id?: string;
  name?: string;
  env?: Record<string, string>;
  run?: string;
}

interface Workflow {
  jobs: Record<string, { steps?: WorkflowStep[] }>;
}

function reviewSteps(): WorkflowStep[] {
  const yaml = (Bun as unknown as { YAML?: { parse(text: string): unknown } }).YAML;
  if (yaml === undefined) throw new Error("Bun.YAML is not available");
  const text = readFileSync(
    join(import.meta.dir, "..", ".github", "workflows", "review.yml"),
    "utf8",
  );
  const workflow = yaml.parse(text) as Workflow;
  const steps = workflow.jobs.review?.steps;
  if (steps === undefined) throw new Error("review.yml has no jobs.review.steps");
  return steps;
}

function semgrepRuleStep(): WorkflowStep {
  const step = reviewSteps().find((candidate) => candidate.id === "semgrep-rules");
  if (step === undefined) throw new Error("review.yml has no semgrep-rules step");
  return step;
}

function runSemgrepStep(target: string, shadowSrc: string, output: string) {
  const script = semgrepRuleStep().run;
  if (script === undefined) throw new Error("semgrep-rules has no run script");
  return spawnSync("/bin/bash", ["-e", "-c", script], {
    cwd: target,
    encoding: "utf8",
    env: { ...process.env, SHADOW_SRC: shadowSrc, GITHUB_OUTPUT: output },
  });
}

describe("consumer Semgrep rules fallback", () => {
  test("the workflow copies shadow's rules when the target has none and passes the fallback flag", () => {
    const step = semgrepRuleStep();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(step.env?.SHADOW_SRC).toBe("${{ github.workspace }}/.shadow-src");
    const runShadow = reviewSteps().find((candidate) => candidate.name === "Run shadow");
    expect(runShadow?.env?.SHADOW_SEMGREP_FALLBACK).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ steps.semgrep-rules.outputs.fallback }}",
    );
    expect(runShadow?.env?.SHADOW_SEMGREP_SOURCE).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ steps.semgrep-rules.outputs.source }}",
    );

    const workspace = scratch();
    const target = join(workspace, "target");
    const shadowSrc = join(workspace, ".shadow-src");
    const output = join(workspace, "github-output");
    mkdirSync(target, { recursive: true });
    write(join(target, ".git", "info", "exclude"), "");
    write(join(shadowSrc, ".semgrep.yml"), "rules:\n  - id: shadow.test\n");
    writeFileSync(output, "");

    const result = runSemgrepStep(target, shadowSrc, output);
    expect(result.status).toBe(0);
    expect(readFileSync(join(target, ".semgrep.yml"), "utf8")).toBe("rules:\n  - id: shadow.test\n");
    expect(readFileSync(join(target, ".git", "info", "exclude"), "utf8")).toContain(".semgrep.yml");
    expect(readFileSync(output, "utf8")).toContain("fallback=true");
    expect(readFileSync(output, "utf8")).toContain(
      `source=${join(shadowSrc, ".semgrep.yml")}`,
    );
    expect(result.stdout).toContain("using shadow's .semgrep.yml");
  });

  test("a target .semgrep.yml always wins over shadow's rules", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const shadowSrc = join(workspace, ".shadow-src");
    const output = join(workspace, "github-output");
    write(join(target, ".semgrep.yml"), "target rules\n");
    write(join(shadowSrc, ".semgrep.yml"), "shadow rules\n");
    writeFileSync(output, "");

    const result = runSemgrepStep(target, shadowSrc, output);
    expect(result.status).toBe(0);
    expect(readFileSync(join(target, ".semgrep.yml"), "utf8")).toBe("target rules\n");
    expect(readFileSync(output, "utf8")).toContain("fallback=false");
    expect(existsSync(join(target, ".semgrep.yaml"))).toBe(false);
  });

  test("another supported target rule name also wins and is not overwritten", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const shadowSrc = join(workspace, ".shadow-src");
    const output = join(workspace, "github-output");
    write(join(target, ".semgrep.yaml"), "target yaml rules\n");
    write(join(shadowSrc, ".semgrep.yml"), "shadow rules\n");
    writeFileSync(output, "");

    const result = runSemgrepStep(target, shadowSrc, output);
    expect(result.status).toBe(0);
    expect(readFileSync(join(target, ".semgrep.yaml"), "utf8")).toBe("target yaml rules\n");
    expect(existsSync(join(target, ".semgrep.yml"))).toBe(false);
    expect(readFileSync(output, "utf8")).toContain("fallback=false");
  });

  test("a missing shadow rule file warns and leaves the target untouched", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const shadowSrc = join(workspace, ".shadow-src");
    const output = join(workspace, "github-output");
    mkdirSync(target, { recursive: true });
    mkdirSync(shadowSrc, { recursive: true });
    writeFileSync(output, "");

    const result = runSemgrepStep(target, shadowSrc, output);
    expect(result.status).toBe(0);
    expect(existsSync(join(target, ".semgrep.yml"))).toBe(false);
    expect(result.stdout).toContain("::warning::no target Semgrep config");
    expect(readFileSync(output, "utf8")).toContain("fallback=false");
  });
});
