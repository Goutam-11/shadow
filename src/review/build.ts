import type { DiffFile, SkippedFile, TruncatedFile } from "../git.ts";
import {
  countSeverities,
  effortFor,
  mergeRiskFor,
  verdictFor,
  type Finding,
  type ReviewReport,
} from "../report.ts";
import { VERSION } from "../version.ts";
import { truncate } from "./text.ts";
import type { ReviewTarget } from "./types.ts";

/**
 * Deterministic report assembly: severity counts, effort, verdict, skip and
 * truncation bookkeeping. No model output is trusted here beyond the findings
 * that already passed parse.ts.
 */

const SECURITY_PATH = /(^|\/)(auth|security|crypto|secrets?)(\/|\.|$)/i;
const MIGRATION_PATH = /(^|\/)migrations?\//i;

export function buildReport(input: {
  files: readonly DiffFile[];
  skipped: readonly SkippedFile[];
  truncated: readonly TruncatedFile[];
  /**
   * Files the prompt budget omitted. They are merged into `diff.filesSkipped`
   * with reason `prompt_budget` and are never counted as reviewed.
   */
  promptOmittedFiles?: readonly SkippedFile[];
  findings: readonly Finding[];
  target: { headSha: string; baseRef: string; mergeBase: string };
  pr?: ReviewTarget;
  model: ReviewReport["model"];
  oneLine: string;
  walkthroughFiles: ReviewReport["walkthrough"]["files"];
  diagram: string;
  risks: readonly string[];
  assessment?: readonly string[];
  /** True only when a test runner completed; see `testsRanFor`. */
  testsRan?: boolean;
  /** Repo-context size and latency when `review.context: auto` (P1). */
  context?: ReviewReport["context"];
  /** Present only when the verifier pass ran; audit trail for P2. */
  verification?: ReviewReport["verification"];
}): ReviewReport {
  const counts = countSeverities(input.findings);
  const promptOmitted = input.promptOmittedFiles ?? [];
  const omittedPaths = new Set(promptOmitted.map((file) => file.path));
  const reviewedFiles = input.files.filter((file) => !omittedPaths.has(file.path));
  const skipped = [...input.skipped];
  const skippedPaths = new Set(skipped.map((file) => file.path));
  for (const file of promptOmitted) {
    if (skippedPaths.has(file.path)) continue;
    skipped.push(file);
    skippedPaths.add(file.path);
  }
  const truncated = input.truncated.filter((file) => !omittedPaths.has(file.path));
  const effort = effortFor({
    changedLines: reviewedFiles.reduce((sum, file) => sum + file.keptLines, 0),
    files: reviewedFiles.length,
    newFiles: reviewedFiles.filter((file) => file.status === "added").length,
    touchesSecurity: reviewedFiles.some((file) => SECURITY_PATH.test(file.path)),
    touchesMigration: reviewedFiles.some((file) => MIGRATION_PATH.test(file.path)),
    filesOutsideSrc: reviewedFiles.filter((file) => !file.path.startsWith("src/")).length,
  });

  return {
    version: 1,
    tool: { name: "shadow", version: VERSION },
    target:
      input.pr === undefined
        ? {
            mode: "local",
            headSha: input.target.headSha,
            baseRef: input.target.baseRef,
            mergeBase: input.target.mergeBase,
          }
        : {
            mode: "pr",
            owner: input.pr.owner,
            repo: input.pr.repo,
            number: input.pr.number,
            headSha: input.target.headSha,
            baseRef: input.target.baseRef,
            mergeBase: input.target.mergeBase,
          },
    generatedAt: new Date().toISOString(),
    model: input.model,
    diff: {
      filesReviewed: reviewedFiles.length,
      filesSkipped: skipped.map((file) => ({ path: file.path, reason: file.reason })),
      truncated: truncated.map((file) => ({ ...file })),
    },
    ...(input.context === undefined ? {} : { context: input.context }),
    summary: {
      verdict: verdictFor(counts),
      oneLine: truncate(input.oneLine, 500),
      effort,
      risk: mergeRiskFor({
        counts,
        securityFindings: input.findings.filter((finding) => finding.category === "security").length,
        skippedFiles: skipped.length,
        truncatedFiles: truncated.length,
        testsRan: input.testsRan ?? false,
      }),
      counts,
    },
    walkthrough: {
      files: input.walkthroughFiles.filter((file) => !omittedPaths.has(file.path)),
      diagram: input.diagram,
      risks: [...input.risks],
      assessment: [...(input.assessment ?? [])],
    },
    findings: [...input.findings],
    ...(input.verification === undefined ? {} : { verification: input.verification }),
  };
}

/**
 * Only a completed `tests` runner is evidence that tests ran; a skip or a
 * crash is not. Structural input so this keeps working when P3 (#23) registers
 * the runner in `ToolName`.
 */
export function testsRanFor(outcomes: readonly { name: string; status: string }[]): boolean {
  return outcomes.some((outcome) => outcome.name === "tests" && outcome.status === "ok");
}

export function walkthroughFilesFor(files: readonly DiffFile[]): ReviewReport["walkthrough"]["files"] {
  return files.map((file) => ({
    path: file.path,
    purpose: purposeFor(file.path),
    risk: riskFor(file.path),
  }));
}

export function dedupe(findings: readonly Finding[]): Finding[] {
  const seen = new Set<string>();
  const unique: Finding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.id)) continue;
    seen.add(finding.id);
    unique.push(finding);
  }
  return unique;
}

function purposeFor(path: string): string {
  if (/(?:^|\/)(?:tests?|specs?)(?:\/|$)/.test(path) || /\.(?:test|spec)\.[^.]+$/.test(path)) {
    return "Test";
  }
  if (path.endsWith(".py")) return "Python source";
  if (/\.(?:[cm]?[jt]sx?)$/.test(path)) return "TypeScript/JavaScript source";
  if (/\.mdx?$/.test(path)) return "Documentation";
  if (/\.(?:json|ya?ml|toml|ini)$/.test(path)) return "Configuration";
  return "Changed file";
}

function riskFor(path: string): "low" | "medium" | "high" {
  if (SECURITY_PATH.test(path) || MIGRATION_PATH.test(path)) return "high";
  if (path.startsWith("src/")) return "medium";
  return "low";
}
