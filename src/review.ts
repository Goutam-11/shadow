import type { ShadowConfig } from "./config.ts";
import { readDiff, type DiffFile, type SkippedFile, type TruncatedFile } from "./git.ts";
import {
  countSeverities,
  effortFor,
  serialiseReport,
  sortFindings,
  verdictFor,
  type Finding,
  type ReportFormat,
  type ReviewReport,
} from "./report.ts";
import { runTools, type ToolPaths } from "./tools.ts";
import { VERSION } from "./version.ts";

/**
 * Local review pipeline for phase 1: git diff -> deterministic tools -> report.
 * No model, no GitHub writes, no network.
 */

export interface ReviewLocalOptions {
  cwd: string;
  config: ShadowConfig;
  baseRef?: string;
  staged?: boolean;
  format?: ReportFormat;
  suppress?: readonly string[];
  toolPaths?: ToolPaths;
}

export interface ReviewLocalResult {
  code: number;
  out: string;
  report: ReviewReport;
}

const SECURITY_PATH = /(^|\/)(auth|security|crypto|secrets?)(\/|\.|$)/i;
const MIGRATION_PATH = /(^|\/)migrations?\//i;

export function reviewLocal(options: ReviewLocalOptions): ReviewLocalResult {
  const format = options.format ?? "md";
  const diff = readDiff({
    cwd: options.cwd,
    ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
    ...(options.staged === undefined ? {} : { staged: options.staged }),
    ignore: options.config.review.ignore,
  });

  const tools = runTools({
    cwd: options.cwd,
    files: diff.files,
    config: options.config,
    ...(options.toolPaths === undefined ? {} : { paths: options.toolPaths }),
  });

  const suppressed = new Set(options.suppress ?? []);
  const findings = dedupe(
    sortFindings(
      tools.findings.filter(
        (finding) =>
          options.config.review.rules[finding.rule] !== "off" && !suppressed.has(finding.rule),
      ),
    ),
  );

  const report = buildReport(diff.files, diff.skipped, diff.truncated, findings, tools.notes, {
    headSha: diff.headSha,
    baseRef: diff.baseRef,
    mergeBase: diff.mergeBase,
  });

  if (diff.files.length === 0 && diff.skipped.length === 0 && format === "md") {
    return {
      code: 0,
      out: "nothing to review: working tree matches origin/main",
      report,
    };
  }

  if (diff.files.length === 0 && diff.skipped.length > 0 && format === "md") {
    const paths = diff.skipped.map((file) => file.path).join(", ");
    return {
      code: 0,
      out: `nothing reviewable: ${diff.skipped.length} files skipped (${paths})`,
      report,
    };
  }

  return { code: 0, out: serialiseReport(report, format), report };
}

function buildReport(
  files: readonly DiffFile[],
  skipped: readonly SkippedFile[],
  truncated: readonly TruncatedFile[],
  findings: readonly Finding[],
  notes: readonly string[],
  target: { headSha: string; baseRef: string; mergeBase: string },
): ReviewReport {
  const counts = countSeverities(findings);
  const effort = effortFor({
    changedLines: files.reduce((sum, file) => sum + file.keptLines, 0),
    files: files.length,
    newFiles: files.filter((file) => file.status === "added").length,
    touchesSecurity: files.some((file) => SECURITY_PATH.test(file.path)),
    touchesMigration: files.some((file) => MIGRATION_PATH.test(file.path)),
    filesOutsideSrc: files.filter((file) => !file.path.startsWith("src/")).length,
  });

  const oneLine =
    findings.length > 0
      ? truncate(findings[0]?.title ?? "Finding", 120)
      : "No findings from deterministic tools.";

  return {
    version: 1,
    tool: { name: "shadow", version: VERSION },
    target: {
      mode: "local",
      headSha: target.headSha,
      baseRef: target.baseRef,
      mergeBase: target.mergeBase,
    },
    generatedAt: new Date().toISOString(),
    model: null,
    diff: {
      filesReviewed: files.length,
      filesSkipped: skipped.map((file) => ({ path: file.path, reason: file.reason })),
      truncated: truncated.map((file) => ({ ...file })),
    },
    summary: {
      verdict: verdictFor(counts),
      oneLine,
      effort,
      counts,
    },
    walkthrough: {
      files: files.map((file) => ({
        path: file.path,
        purpose: purposeFor(file.path),
        risk: riskFor(file.path),
      })),
      diagram: diagramFor(files, findings, skipped.length),
      risks: [
        ...notes,
        "Deterministic tools only — model review starts in phase 2.",
      ],
    },
    findings: [...findings],
  };
}

function dedupe(findings: readonly Finding[]): Finding[] {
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

function diagramFor(
  files: readonly DiffFile[],
  findings: readonly Finding[],
  skipped: number,
): string {
  const lines = ["flowchart LR"];
  if (files.length === 0) {
    lines.push(`  N["${skipped} skipped"] --> T["tools"]`);
  } else {
    files.slice(0, 8).forEach((file, index) => {
      lines.push(`  F${index}["${mermaidLabel(file.path)}"] --> T["tools"]`);
    });
  }
  const noun = findings.length === 1 ? "finding" : "findings";
  lines.push(`  T --> R["${findings.length} ${noun}"]`);
  return lines.join("\n");
}

function mermaidLabel(value: string): string {
  return value.replace(/["\\]/g, "");
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
