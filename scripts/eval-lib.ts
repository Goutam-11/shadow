import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, type ContextSetting } from "../src/config.ts";
import { readDiff } from "../src/git.ts";
import { createOpenCodeClient, type ModelClient } from "../src/model.ts";
import { parseModelReview, reviewLocal } from "../src/review.ts";
import type { Finding } from "../src/report.ts";

/**
 * The review-quality harness. It is deliberately small: 24 labelled cases,
 * a recorded model response per case, and a per-case baseline. It measures the
 * pipeline around the model (anchors, drops, inline) rather than claiming to
 * benchmark the model.
 */

export interface EvalExpected {
  path: string;
  line: number;
  category?: string;
}

export interface EvalCase {
  id: string;
  kind: string;
  head: Record<string, string>;
  expected: EvalExpected[];
  /** Recorded model content; ignored in live mode. */
  response: unknown;
}

interface EvalCasesFile {
  version: 1;
  defaultBase: Record<string, string>;
  cases: EvalCase[];
}

export interface EvalCaseResult {
  id: string;
  kind: string;
  expected: number;
  matched: number;
  findings: number;
  falsePositives: number;
  dropped: number;
  inline: number;
  claims: number;
  anchored: number;
  /** Model input tokens for this case; the context delta is measured from it. */
  inputTokens: number;
  ok: boolean;
}

export interface EvalTotals {
  cases: number;
  expected: number;
  matched: number;
  findings: number;
  falsePositives: number;
  dropped: number;
  inline: number;
  claims: number;
  anchored: number;
  inputTokens: number;
  recall: number;
  precision: number;
  anchorPrecision: number;
}

export interface EvalResult {
  cases: EvalCaseResult[];
  totals: EvalTotals;
  regressions: string[];
  durationMs: number;
}

export interface EvalOptions {
  mode: "recorded" | "live";
  apiKey?: string;
  compare?: boolean;
  /** Override `review.context` for the run, so off/auto can be compared. */
  context?: ContextSetting;
}

const CASES_PATH = join(import.meta.dir, "..", "test", "eval", "cases", "cases.json");
const BASELINE_PATH = join(import.meta.dir, "..", "test", "eval", "baseline.json");

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
}

function materialise(
  root: string,
  files: Readonly<Record<string, string>>,
): void {
  writeFiles(root, files);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "shadow eval"]);
  git(root, ["config", "user.email", "eval@shadow.local"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "base"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

function recordedClient(content: string): ModelClient {
  return {
    async complete() {
      return {
        content,
        usage: { inputTokens: 1_200, outputTokens: 500 },
        model: "deepseek-v4.1-flash",
        attempts: 1,
      };
    },
  };
}

function liveClient(apiKey: string): { client: ModelClient; captured: () => string } {
  const base = createOpenCodeClient({ apiKey, model: "deepseek-v4.1-flash" });
  let captured = "";
  return {
    captured: () => captured,
    client: {
      async complete(request) {
        const response = await base.complete(request);
        captured = response.content;
        return response;
      },
    },
  };
}

function matchExpected(
  findings: readonly Finding[],
  expected: readonly EvalExpected[],
): { matched: number; falsePositives: number } {
  const remaining = [...findings];
  let matched = 0;
  for (const want of expected) {
    const index = remaining.findIndex(
      (finding) =>
        finding.path === want.path &&
        finding.line === want.line &&
        (want.category === undefined || finding.category === want.category),
    );
    if (index >= 0) {
      remaining.splice(index, 1);
      matched += 1;
    }
  }
  return { matched, falsePositives: remaining.length };
}

async function runCase(
  testCase: EvalCase,
  defaultBase: Readonly<Record<string, string>>,
  options: EvalOptions,
): Promise<EvalCaseResult> {
  const root = mkdtempSync(join(tmpdir(), "shadow-eval-"));
  try {
    materialise(root, defaultBase);
    writeFiles(root, testCase.head);
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });

    const config = loadConfig({ cwd: root, home }).config;
    if (options.context !== undefined) config.review.context = options.context;
    const diff = readDiff({ cwd: root, ignore: config.review.ignore });
    for (const want of testCase.expected) {
      const file = diff.files.find((candidate) => candidate.path === want.path);
      const inside = file?.ranges.some((range) => want.line >= range.start && want.line <= range.end);
      if (!inside) {
        throw new Error(`case ${testCase.id}: expected ${want.path}:${want.line} is not a changed line`);
      }
    }

    let content: string;
    let client: ModelClient;
    let inputTokens = 0;
    if (options.mode === "live") {
      if (options.apiKey === undefined || options.apiKey === "") {
        throw new Error("live eval requires OPENCODE_API_KEY");
      }
      const live = liveClient(options.apiKey);
      client = live.client;
      const result = await reviewLocal({
        cwd: root,
        config,
        modelClient: client,
        format: "json",
        toolPaths: {},
      });
      if (result.code !== 0) throw new Error(`case ${testCase.id}: review failed with exit ${result.code}`);
      content = live.captured();
      inputTokens = result.report.model?.inputTokens ?? 0;
    } else {
      content = JSON.stringify(testCase.response);
      client = recordedClient(content);
      const result = await reviewLocal({
        cwd: root,
        config,
        modelClient: client,
        format: "json",
        toolPaths: {},
      });
      if (result.code !== 0) throw new Error(`case ${testCase.id}: review failed with exit ${result.code}`);
      inputTokens = result.report.model?.inputTokens ?? 0;
      const parsed = parseModelReview(content, diff.files, 20);
      const reportIds = new Set(result.report.findings.map((finding) => finding.id));
      const lost = parsed.findings.filter((finding) => !reportIds.has(finding.id));
      if (lost.length > 0) {
        throw new Error(
          `case ${testCase.id}: pipeline dropped ${lost.length} anchored finding(s)`,
        );
      }
    }

    if (diff.files.length === 0) {
      return {
        id: testCase.id,
        kind: testCase.kind,
        expected: testCase.expected.length,
        matched: 0,
        findings: 0,
        falsePositives: 0,
        dropped: 0,
        inline: 0,
        claims: 0,
        anchored: 0,
        inputTokens,
        ok: testCase.expected.length === 0,
      };
    }

    const parsed = parseModelReview(content, diff.files, 20);
    const { matched, falsePositives } = matchExpected(parsed.findings, testCase.expected);
    const inline = parsed.findings
      .filter(
        (finding) =>
          finding.severity === "blocker" ||
          (finding.severity === "major" && finding.suggestion !== undefined),
      )
      .slice(0, config.budget.maxInlineComments).length;
    return {
      id: testCase.id,
      kind: testCase.kind,
      expected: testCase.expected.length,
      matched,
      findings: parsed.findings.length,
      falsePositives,
      dropped: parsed.dropped,
      inline,
      claims: parsed.findings.length + parsed.dropped,
      anchored: parsed.findings.length,
      inputTokens,
      ok: matched === testCase.expected.length && falsePositives === 0,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function totalsFor(cases: readonly EvalCaseResult[]): EvalTotals {
  const sum = (pick: (testCase: EvalCaseResult) => number): number =>
    cases.reduce((total, testCase) => total + pick(testCase), 0);
  const expected = sum((testCase) => testCase.expected);
  const matched = sum((testCase) => testCase.matched);
  const findings = sum((testCase) => testCase.findings);
  const dropped = sum((testCase) => testCase.dropped);
  const anchored = sum((testCase) => testCase.anchored);
  return {
    cases: cases.length,
    expected,
    matched,
    findings,
    falsePositives: sum((testCase) => testCase.falsePositives),
    dropped,
    inline: sum((testCase) => testCase.inline),
    claims: anchored + dropped,
    anchored,
    inputTokens: sum((testCase) => testCase.inputTokens),
    recall: expected === 0 ? 1 : matched / expected,
    precision: findings === 0 ? 1 : matched / findings,
    anchorPrecision: anchored + dropped === 0 ? 1 : anchored / (anchored + dropped),
  };
}

function loadBaseline(): { cases: Record<string, EvalCaseResult>; totals: EvalTotals } | undefined {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as {
      cases: Record<string, EvalCaseResult>;
      totals: EvalTotals;
    };
  } catch {
    return undefined;
  }
}

export function writeBaseline(result: EvalResult): void {
  const cases = Object.fromEntries(result.cases.map((testCase) => [testCase.id, testCase]));
  writeFileSync(
    BASELINE_PATH,
    `${JSON.stringify({ version: 1, generatedAt: new Date().toISOString(), cases, totals: result.totals }, null, 2)}\n`,
  );
}

export function compareToBaseline(
  cases: readonly EvalCaseResult[],
  totals: EvalTotals,
  baseline: { cases: Record<string, EvalCaseResult>; totals: EvalTotals } | undefined,
): string[] {
  if (baseline === undefined) return ["baseline missing; run bun run eval --update"];
  const regressions: string[] = [];
  for (const testCase of cases) {
    const previous = baseline.cases[testCase.id];
    if (previous === undefined) {
      regressions.push(`case ${testCase.id}: new case, no baseline`);
      continue;
    }
    if (testCase.matched < previous.matched) {
      regressions.push(
        `case ${testCase.id}: matched ${testCase.matched} < baseline ${previous.matched}`,
      );
    }
    if (testCase.falsePositives > previous.falsePositives) {
      regressions.push(
        `case ${testCase.id}: false positives ${testCase.falsePositives} > baseline ${previous.falsePositives}`,
      );
    }
    if (testCase.dropped > previous.dropped) {
      regressions.push(
        `case ${testCase.id}: dropped claims ${testCase.dropped} > baseline ${previous.dropped}`,
      );
    }
  }
  if (totals.recall + 0.0001 < baseline.totals.recall - 0.05) {
    regressions.push(
      `recall ${(totals.recall * 100).toFixed(1)}% is more than 5 points below baseline ${(baseline.totals.recall * 100).toFixed(1)}%`,
    );
  }
  if (totals.precision + 0.0001 < baseline.totals.precision - 0.05) {
    regressions.push(
      `precision ${(totals.precision * 100).toFixed(1)}% is more than 5 points below baseline ${(baseline.totals.precision * 100).toFixed(1)}%`,
    );
  }
  return regressions;
}

export async function runEval(options: EvalOptions): Promise<EvalResult> {
  const data = JSON.parse(readFileSync(CASES_PATH, "utf8")) as EvalCasesFile;
  if (!Array.isArray(data.cases) || data.cases.length === 0) {
    throw new Error(`${CASES_PATH} has no cases`);
  }
  const started = Date.now();
  const cases: EvalCaseResult[] = [];
  for (const testCase of data.cases) {
    try {
      cases.push(await runCase(testCase, data.defaultBase, options));
    } catch (error) {
      throw new Error(`${testCase.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const totals = totalsFor(cases);
  const regressions =
    options.compare === false || options.mode === "live"
      ? []
      : compareToBaseline(cases, totals, loadBaseline());
  return { cases, totals, regressions, durationMs: Date.now() - started };
}
