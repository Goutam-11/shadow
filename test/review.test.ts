import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { decideConclusion } from "../src/action.ts";
import { run } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { readDiff } from "../src/git.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "../src/model.ts";
import { parseModelReview, reviewLocal } from "../src/review.ts";
import { findingId, type ReviewReport } from "../src/report.ts";
import { createSeededBugRepo } from "./fixtures/seeded-bug/setup.ts";

function findRuff(): string | undefined {
  const fromPath = Bun.which("ruff");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "home", ".local", "bin", "ruff");
  return existsSync(local) ? local : undefined;
}

const recorded = JSON.parse(
  readFileSync(join(import.meta.dir, "recorded", "seeded-bug.json"), "utf8"),
) as unknown;

function recordedClient() {
  return createOpenCodeClient({
    apiKey: "test-key",
    model: "deepseek-v4.1-flash",
    fetchImpl: async () =>
      new Response(JSON.stringify(recorded), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
}

const emptyModelOutput = JSON.stringify({
  summary: { oneLine: "Delta reviewed." },
  walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", assessment: [] },
  findings: [],
});

function contentClient(content: string): ModelClient {
  return {
    complete: async () => ({
      content,
      usage: { inputTokens: 100, outputTokens: 10 },
      model: "deepseek-v4.1-flash",
      attempts: 1,
    }),
  };
}

function emptyFindingsClient(): ModelClient {
  return contentClient(emptyModelOutput);
}

function capturingClient(content = emptyModelOutput): { client: ModelClient; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      async complete(request) {
        prompts.push(request.user);
        return {
          content,
          usage: { inputTokens: 100, outputTokens: 10 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

function modelOutputWith(findings: unknown[]): string {
  return JSON.stringify({
    summary: { oneLine: "Delta reviewed." },
    walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", assessment: [] },
    findings,
  });
}

function deltaFixture() {
  const fixture = createSeededBugRepo();
  const home = join(fixture.root, "home");
  mkdirSync(home, { recursive: true });
  const config = loadConfig({ cwd: fixture.root, home }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.gitleaks = "off";
  config.tools.osv = "off";
  return { root: fixture.root, config, cleanup: fixture.cleanup };
}

describe("shadow review — phase 2", () => {
  const ruffPath = findRuff();
  const reviewTest = ruffPath === undefined ? test.skip : test;

  reviewTest("recorded run emits the walkthrough and the seeded blocker", async () => {
    if (ruffPath === undefined) return;
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "json"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
        modelClient: recordedClient(),
      });

      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as ReviewReport;

      expect(report.version).toBe(1);
      expect(report.tool).toEqual({ name: "shadow", version: "1.0.1" });
      expect(report.target.mode).toBe("local");
      expect(report.model).toEqual({
        id: "deepseek-v4.1-flash",
        provider: "opencode-go",
        inputTokens: 48213,
        outputTokens: 3120,
        requests: 1,
      });
      expect(report.diff.filesReviewed).toBe(3);
      expect(report.diff.filesSkipped).toEqual([{ path: "bun.lockb", reason: "lockfile" }]);
      expect(report.summary.verdict).toBe("request_changes");
      expect(report.summary.effort).toBeGreaterThanOrEqual(1);
      expect(report.summary.effort).toBeLessThanOrEqual(5);
      // One blocker, no security finding, no truncation: display-only band.
      expect(report.summary.risk).toBe("high");
      expect(report.summary.counts.blocker).toBe(1);
      expect(report.walkthrough.files).toHaveLength(3);
      expect(report.walkthrough.diagram).toContain("sequenceDiagram");
      expect(report.walkthrough.diagram).not.toContain("```");
      expect(report.error).toBeUndefined();

      const blocker = report.findings.find((finding) => finding.rule === "logic/ordering");
      expect(blocker).toBeDefined();
      expect(blocker?.path).toBe("src/install.ts");
      expect(blocker?.line).toBe(42);
      expect(blocker?.severity).toBe("blocker");
      expect(blocker?.id).toMatch(/^[0-9a-f]{8}$/);

      const f401 = report.findings.find((finding) => finding.rule === "ruff/F401");
      expect(f401).toBeDefined();
      expect(f401?.path).toBe("src/bake.py");
      expect(f401?.line).toBe(7);
    } finally {
      fixture.cleanup();
    }
  });

  test("a model failure is visible and never looks like a clean review", async () => {
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "json"], {
        cwd: fixture.root,
        home,
        modelClient: {
          complete: async () => {
            throw new ModelError("model returned 500 twice", 2, 500);
          },
        },
      });

      expect(result.code).toBe(2);
      expect(result.out).toContain("review failed");
      expect(result.out).toContain("model returned 500 twice");
    } finally {
      fixture.cleanup();
    }
  });

  reviewTest("markdown renders exactly one mermaid block", async () => {
    if (ruffPath === undefined) return;
    const fixture = createSeededBugRepo();
    try {
      const home = join(fixture.root, "home");
      mkdirSync(home, { recursive: true });

      const result = await run(["review", "--format", "md"], {
        cwd: fixture.root,
        home,
        toolPaths: { ruff: ruffPath },
        modelClient: recordedClient(),
      });

      expect(result.code).toBe(0);
      expect(result.out).toContain("shadow review");
      expect(result.out).toContain("src/install.ts:42");
      expect(result.out).toMatch(/```mermaid/g);
      expect(result.out.match(/```mermaid/g)?.length).toBe(1);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("delta carry-forward and anchor evidence (issue #44)", () => {
  const prior = {
    id: "deadbeef",
    path: "src/untouched.ts",
    severity: "blocker" as const,
    title: "Manifest is written after bake() reads it",
    line: 12,
    category: "bug" as const,
  };

  test("a prior blocker whose anchor is unchanged is carried into the report", async () => {
    const fixture = deltaFixture();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
        deltaReview: true,
        priorFindings: [prior],
      });

      const carried = review.report.findings.find((finding) => finding.id === prior.id);
      expect(carried?.path).toBe("src/untouched.ts");
      expect(carried?.line).toBe(12);
      expect(carried?.severity).toBe("blocker");
      expect(review.report.summary.counts.blocker).toBe(1);
      expect(review.report.summary.verdict).toBe("request_changes");
      expect(review.report.summary.oneLine).toContain("1 prior finding still open on an unchanged anchor");
      expect(
        review.report.walkthrough.risks.some(
          (risk) => risk.includes("still open from a prior review") && risk.includes("src/untouched.ts:12"),
        ),
      ).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test("changed ranges are exposed per path in diagnostics", async () => {
    const fixture = deltaFixture();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
      });

      const install = review.diagnostics.changedRanges.find((file) => file.path === "src/install.ts");
      expect(install?.status).toBe("modified");
      expect(install?.ranges).toContainEqual({ start: 28, end: 44 });
      expect(review.diagnostics.changedPaths).toContain("src/install.ts");
    } finally {
      fixture.cleanup();
    }
  });

  test("a prior finding whose anchor line is inside the changed range is not carried", async () => {
    const fixture = deltaFixture();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
        deltaReview: true,
        priorFindings: [{ ...prior, path: "src/install.ts", line: 42 }],
      });

      expect(review.report.findings.some((finding) => finding.id === prior.id)).toBe(false);
      expect(review.report.summary.counts.blocker).toBe(0);
      expect(review.report.summary.verdict).toBe("clean");
    } finally {
      fixture.cleanup();
    }
  });

  test("a path-only .review.yml dismissal suppresses a carried finding", async () => {
    const fixture = deltaFixture();
    fixture.config.feedback = [{ path: "src/untouched.ts", reason: "known and accepted" }];
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
        deltaReview: true,
        priorFindings: [prior],
      });

      expect(review.report.findings).toHaveLength(0);
      expect(review.report.summary.counts.blocker).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });

  test("a prior finding with an unknown anchor stays open without a line-1 claim", async () => {
    const fixture = deltaFixture();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
        deltaReview: true,
        priorFindings: [{ ...prior, line: null }],
      });

      const carried = review.report.findings.find((finding) => finding.id === prior.id);
      expect(carried?.line).toBe(1);
      expect(carried?.carried).toBe("anchor-unknown");
      expect(carried?.body).toContain("anchor line is no longer available");
      expect(review.report.summary.counts.blocker).toBe(1);
      expect(
        review.report.walkthrough.risks.some(
          (risk) =>
            risk.includes("from a prior review (anchor unknown)") &&
            risk.includes("src/untouched.ts (anchor unknown)"),
        ),
      ).toBe(true);
      expect(review.report.walkthrough.risks.some((risk) => risk.includes("src/untouched.ts:1"))).toBe(
        false,
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("a same-title finding at a different line does not suppress the carried prior finding", async () => {
    const fixture = deltaFixture();
    try {
      const reReported = {
        rule: "logic/re-reported",
        severity: "blocker",
        category: "bug",
        path: "src/install.ts",
        line: 42,
        side: "RIGHT",
        title: prior.title,
        body: "The same ordering issue, re-reported on the current anchor.",
        evidence: "model: current diff",
        confidence: "high",
      };
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: contentClient(modelOutputWith([reReported])),
        format: "json",
        toolPaths: {},
        deltaReview: true,
        priorFindings: [{ ...prior, path: "src/install.ts", line: 45 }],
      });

      const sameTitle = review.report.findings.filter(
        (finding) => finding.path === "src/install.ts" && finding.title === prior.title,
      );
      // Two different issues on different lines can share a title: the
      // current finding at line 42 does not suppress the carried prior
      // finding at line 45.
      expect(sameTitle).toHaveLength(2);
      expect(sameTitle.some((finding) => finding.id === prior.id && finding.carried === "anchor-unchanged")).toBe(
        true,
      );
      expect(sameTitle.some((finding) => finding.rule === "logic/re-reported")).toBe(true);
      expect(review.report.summary.counts.blocker).toBe(2);
    } finally {
      fixture.cleanup();
    }
  });

  test("a non-delta review does not carry prior findings", async () => {
    const fixture = deltaFixture();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: emptyFindingsClient(),
        format: "json",
        toolPaths: {},
        priorFindings: [prior],
      });

      expect(review.report.findings.some((finding) => finding.id === prior.id)).toBe(false);
      expect(review.report.summary.counts.blocker).toBe(0);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("quick wins — issue #51", () => {
  test("review.paths instructions join the trusted policy for matching paths and warn when unmatched", async () => {
    const fixture = deltaFixture();
    fixture.config.review.instructions = "Base policy: keep changes minimal.";
    fixture.config.review.paths = {
      "src/*.ts": { instructions: "TypeScript paths need a test." },
      "docs/**": { instructions: "Unmatched docs policy must not leak." },
    };
    const captured = capturingClient();
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: captured.client,
        format: "json",
        toolPaths: {},
      });

      const prompt = captured.prompts[0] ?? "";
      const start = prompt.indexOf("<repo_instructions>");
      const end = prompt.indexOf("</repo_instructions>");
      const policy = prompt.slice(start, end);
      expect(policy).toContain("Base policy: keep changes minimal.");
      expect(policy).toContain("Path-specific instructions for src/*.ts:");
      expect(policy).toContain("TypeScript paths need a test.");
      expect(policy).not.toContain("Unmatched docs policy must not leak.");
      expect(prompt).not.toContain("Unmatched docs policy must not leak.");
      expect(review.report.walkthrough.risks).toContain(
        'path instructions for "docs/**" matched no changed files',
      );
      expect(
        review.report.walkthrough.risks.some((risk) => risk.includes('"src/*.ts"')),
      ).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });
});

/** The verifier pass (P2, #22) comes after the recorded review response. */
interface VerifierFixture {
  root: string;
  home: string;
  config: ReturnType<typeof loadConfig>["config"];
  content: string;
  blockerId: string;
  cleanup: () => void;
}

function verifierFixture(): VerifierFixture {
  const fixture = createSeededBugRepo();
  const home = join(fixture.root, "home");
  mkdirSync(home, { recursive: true });
  const config = loadConfig({ cwd: fixture.root, home }).config;
  config.review.verify = "candidates";

  const body = recorded as { choices: Array<{ message: { content: string } }> };
  const content = body.choices[0]?.message.content ?? "";
  const diff = readDiff({ cwd: fixture.root, ignore: config.review.ignore });
  const blocker = parseModelReview(content, diff.files, 20).findings.find(
    (finding) => finding.rule === "logic/ordering",
  );
  if (blocker === undefined) throw new Error("recorded fixture no longer has the ordering blocker");

  return { root: fixture.root, home, config, content, blockerId: blocker.id, cleanup: fixture.cleanup };
}

interface StagedClient {
  client: ModelClient;
  calls: () => number;
}

function stagedClient(main: string, verifier: string | Error): StagedClient {
  let calls = 0;
  return {
    calls: () => calls,
    client: {
      async complete() {
        calls += 1;
        if (calls === 1) {
          return {
            content: main,
            usage: { inputTokens: 48213, outputTokens: 3120 },
            model: "deepseek-v4.1-flash",
            attempts: 1,
          };
        }
        if (verifier instanceof Error) throw verifier;
        return {
          content: verifier,
          usage: { inputTokens: 400, outputTokens: 80 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

function verdictContent(id: string, verdict: string, reason: string): string {
  return JSON.stringify({ verdicts: [{ id, verdict, reason }] });
}

describe("shadow review — verifier pass (P2 #22)", () => {
  test("a rejected blocker is dropped and the check passes", async () => {
    const fixture = verifierFixture();
    try {
      const staged = stagedClient(
        fixture.content,
        verdictContent(fixture.blockerId, "rejected", "bake() tolerates a missing manifest"),
      );
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      expect(staged.calls()).toBe(2);
      expect(review.report.findings.some((finding) => finding.rule === "logic/ordering")).toBe(false);
      expect(review.report.summary.counts.blocker).toBe(0);
      expect(review.report.verification).toEqual({
        candidates: 1,
        confirmed: 0,
        rejected: 1,
        uncertain: 0,
        requests: 1,
        verdicts: [
          {
            id: fixture.blockerId,
            verdict: "rejected",
            reason: "bake() tolerates a missing manifest",
          },
        ],
        dropped: [
          {
            id: fixture.blockerId,
            path: "src/install.ts",
            line: 42,
            severity: "blocker",
            title: "Manifest is written after bake() reads it",
            verdict: "rejected",
            reason: "bake() tolerates a missing manifest",
          },
        ],
      });
      // D5: both calls are counted, tokens and requests.
      expect(review.report.model?.requests).toBe(2);
      expect(review.report.model?.inputTokens).toBe(48213 + 400);
      expect(review.report.model?.outputTokens).toBe(3120 + 80);

      // Driven through the real conclusion helper, not just the report shape.
      const decision = decideConclusion({
        report: review.report,
        diagnostics: review.diagnostics,
        inlineAttempted: 0,
        inlineFailures: 0,
      });
      expect(decision.conclusion).toBe("success");
      expect(decision.title).not.toContain("blocker");
    } finally {
      fixture.cleanup();
    }
  });

  test("a rejected blocker produces a visible walkthrough note", async () => {
    const fixture = verifierFixture();
    try {
      const staged = stagedClient(
        fixture.content,
        verdictContent(fixture.blockerId, "rejected", "bake() tolerates a missing manifest"),
      );
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      expect(review.report.walkthrough.risks).toContain(
        'verifier rejected blocker src/install.ts:42 "Manifest is written after bake() reads it": bake() tolerates a missing manifest',
      );
      // max 6 candidate notes, so one rejected candidate is one note.
      expect(
        review.report.walkthrough.risks.filter((risk) => risk.startsWith("verifier rejected ")),
      ).toHaveLength(1);
    } finally {
      fixture.cleanup();
    }
  });

  test("a confirmed blocker survives and still fails the check", async () => {
    const fixture = verifierFixture();
    try {
      const staged = stagedClient(
        fixture.content,
        verdictContent(fixture.blockerId, "confirmed", "the write runs after bake() reads the manifest"),
      );
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      const blocker = review.report.findings.find((finding) => finding.rule === "logic/ordering");
      expect(blocker).toBeDefined();
      expect(blocker?.confidence).toBe("high");
      expect(review.report.summary.counts.blocker).toBe(1);
      expect(review.report.verification?.confirmed).toBe(1);

      const decision = decideConclusion({
        report: review.report,
        diagnostics: review.diagnostics,
        inlineAttempted: 0,
        inlineFailures: 0,
      });
      expect(decision.conclusion).toBe("failure");
      expect(decision.title).toContain("1 blocker");
    } finally {
      fixture.cleanup();
    }
  });

  test("an unknown id and a new path from the verifier are ignored", async () => {
    const fixture = verifierFixture();
    try {
      // The verifier invented a new finding on a path that is not in the diff
      // and never answered for the real candidate.
      const staged = stagedClient(
        fixture.content,
        JSON.stringify({
          verdicts: [
            { id: "deadbeef", verdict: "confirmed", reason: "invented", path: "src/evil.ts", line: 1 },
          ],
        }),
      );
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      // Tool findings may also be present (CI installs the pinned linters), so
      // assert on the candidate itself rather than the total.
      const kept = review.report.findings.filter((finding) => finding.rule === "logic/ordering");
      expect(kept).toHaveLength(1);
      expect(kept[0]?.path).toBe("src/install.ts");
      expect(review.report.findings.some((finding) => finding.path === "src/evil.ts")).toBe(false);
      // No verdict for a candidate means uncertain: kept, with confidence lowered.
      expect(kept[0]?.confidence).toBe("medium");
      expect(review.report.verification?.uncertain).toBe(1);
      expect(review.report.verification?.confirmed).toBe(0);
      expect(review.report.verification?.verdicts[0]?.verdict).toBe("uncertain");
    } finally {
      fixture.cleanup();
    }
  });

  test("dropped[] lists only rejected candidates when verdicts are mixed", async () => {
    const fixture = verifierFixture();
    try {
      const raw = [
        {
          rule: "logic/a",
          severity: "blocker",
          line: 40,
          confidence: "high",
          title: "rejected candidate",
        },
        {
          rule: "logic/b",
          severity: "major",
          line: 41,
          confidence: "high",
          title: "confirmed candidate",
        },
        {
          rule: "logic/c",
          severity: "major",
          line: 42,
          confidence: "high",
          title: "uncertain candidate",
        },
      ];
      const content = JSON.stringify({
        summary: { oneLine: "three candidates" },
        walkthrough: { files: [], diagram: "flowchart LR\n  A-->B", assessment: [] },
        findings: raw.map((entry) => ({
          rule: entry.rule,
          severity: entry.severity,
          category: "bug",
          path: "src/install.ts",
          line: entry.line,
          side: "RIGHT",
          title: entry.title,
          body: `body for ${entry.title}`,
          evidence: "model",
          confidence: entry.confidence,
        })),
      });
      const ids = raw.map((entry) => findingId("src/install.ts", entry.rule, entry.title));
      const verifier = JSON.stringify({
        verdicts: [
          { id: ids[0], verdict: "rejected", reason: "not a real problem" },
          { id: ids[1], verdict: "confirmed", reason: "real" },
          { id: ids[2], verdict: "uncertain", reason: "not enough context" },
        ],
      });
      const staged = stagedClient(content, verifier);
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      expect(review.report.verification).toMatchObject({
        candidates: 3,
        confirmed: 1,
        rejected: 1,
        uncertain: 1,
        dropped: [
          {
            id: ids[0],
            path: "src/install.ts",
            line: 40,
            severity: "blocker",
            title: "rejected candidate",
            verdict: "rejected",
            reason: "not a real problem",
          },
        ],
      });
      expect(review.report.findings.some((finding) => finding.rule === "logic/a")).toBe(false);
      expect(review.report.findings.some((finding) => finding.rule === "logic/b")).toBe(true);
      expect(review.report.findings.find((finding) => finding.rule === "logic/c")?.confidence).toBe(
        "medium",
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("a blocked verifier call fails the review instead of silently skipping verification", async () => {
    const fixture = verifierFixture();
    try {
      const staged = stagedClient(
        fixture.content,
        new ModelError("request budget: 40 requests this hour (budget.maxRequestsPerHour)", 1, 429),
      );
      await expect(
        reviewLocal({
          cwd: fixture.root,
          config: fixture.config,
          modelClient: staged.client,
          format: "json",
          toolPaths: {},
        }),
      ).rejects.toThrow(/request budget/);
      expect(staged.calls()).toBe(2);
    } finally {
      fixture.cleanup();
    }
  });

  test("context: auto gives the verifier the repo context and PR intent", async () => {
    const fixture = verifierFixture();
    fixture.config.review.context = "auto";
    fixture.config.tools.eslint = "off";
    fixture.config.tools.biome = "off";
    fixture.config.tools.ruff = "off";
    fixture.config.tools.mypy = "off";
    fixture.config.tools.semgrep = "off";
    fixture.config.tools.gitleaks = "off";
    fixture.config.tools.osv = "off";
    const prompts: string[] = [];
    let calls = 0;
    const client: ModelClient = {
      async complete(request) {
        prompts.push(request.user);
        calls += 1;
        if (calls === 1) {
          return {
            content: fixture.content,
            usage: { inputTokens: 48213, outputTokens: 3120 },
            model: "deepseek-v4.1-flash",
            attempts: 1,
          };
        }
        return {
          content: verdictContent(
            fixture.blockerId,
            "confirmed",
            "src/manifest.ts shows bake() reads the manifest before the write",
          ),
          usage: { inputTokens: 400, outputTokens: 80 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    };
    try {
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: client,
        format: "json",
        toolPaths: {},
        prIntent: {
          title: "feat: reorder install",
          body: "Bake after writing the manifest, or explain why the order changed.",
        },
      });

      expect(calls).toBe(2);
      const verifierPrompt = prompts[1] ?? "";
      expect(verifierPrompt).toContain("<repo_context>");
      expect(verifierPrompt.match(/<repo_context>/g)?.length).toBe(1);
      expect(verifierPrompt).toContain("## File: src/manifest.ts:");
      expect(verifierPrompt).toContain("readManifest");
      expect(verifierPrompt).toContain("<pr_intent>");
      expect(verifierPrompt).toContain("Title: feat: reorder install");
      expect(verifierPrompt).toContain("Bake after writing the manifest");
      expect(verifierPrompt).not.toContain("<repo_instructions>");
      expect(verifierPrompt).toContain(fixture.blockerId);
      expect(review.report.verification?.confirmed).toBe(1);
      expect(review.report.findings.some((finding) => finding.rule === "logic/ordering")).toBe(
        true,
      );
    } finally {
      fixture.cleanup();
    }
  });

  test("verify off (the default) makes exactly one model call", async () => {
    const fixture = verifierFixture();
    try {
      fixture.config.review.verify = "off";
      const staged = stagedClient(fixture.content, verdictContent(fixture.blockerId, "rejected", "unused"));
      const review = await reviewLocal({
        cwd: fixture.root,
        config: fixture.config,
        modelClient: staged.client,
        format: "json",
        toolPaths: {},
      });

      expect(staged.calls()).toBe(1);
      expect(review.report.verification).toBeUndefined();
      expect(review.report.model?.requests).toBe(1);
      expect(review.report.findings.some((finding) => finding.rule === "logic/ordering")).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });
});
