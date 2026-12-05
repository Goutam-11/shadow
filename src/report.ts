import { createHash } from "node:crypto";

/**
 * The report is the contract between the pipeline, the CLI, the Action and the
 * skills. This module is its only serializer (single-writer rule).
 */

export type Severity = "blocker" | "major" | "minor" | "nit";
export type Verdict = "request_changes" | "comment" | "clean";
export type Category = "bug" | "security" | "perf" | "maintainability" | "style" | "docs" | "test";
export type Confidence = "high" | "medium" | "low";

export interface Finding {
  /** sha1(`${path}:${line}:${rule}:${normalise(title)}`).slice(0, 8) */
  id: string;
  rule: string;
  severity: Severity;
  category: Category;
  path: string;
  /** In the NEW file, 1-based. */
  line: number;
  startLine?: number;
  side: "RIGHT" | "LEFT";
  title: string;
  body: string;
  evidence: string;
  suggestion?: { startLine: number; line: number; replacement: string };
  confidence: Confidence;
}

export type SkipReason = "lockfile" | "generated" | "vendor" | "binary" | "ignored";

export interface ReviewReport {
  version: 1;
  tool: { name: "shadow"; version: string };
  target: {
    mode: "local" | "pr";
    owner?: string;
    repo?: string;
    number?: number;
    headSha: string;
    baseRef: string;
    mergeBase: string;
  };
  /** ISO 8601 UTC. */
  generatedAt: string;
  model: { id: string; provider: "opencode-go"; inputTokens: number; outputTokens: number } | null;
  diff: {
    filesReviewed: number;
    filesSkipped: Array<{ path: string; reason: SkipReason }>;
    truncated: Array<{ path: string; keptLines: number; totalLines: number }>;
  };
  summary: {
    verdict: Verdict;
    /** <= 120 chars, the single thing to fix first. */
    oneLine: string;
    effort: 1 | 2 | 3 | 4 | 5;
    counts: Record<Severity, number>;
  };
  walkthrough: {
    files: Array<{ path: string; purpose: string; risk: "low" | "medium" | "high" }>;
    /** One mermaid block, no fences inside. */
    diagram: string;
    risks: string[];
  };
  findings: Finding[];
  error?: { stage: "model" | "tools" | "github"; message: string; tried: number };
}

export type ReportFormat = "md" | "json";

export interface EffortInput {
  changedLines: number;
  files: number;
  newFiles: number;
  touchesSecurity: boolean;
  touchesMigration: boolean;
  filesOutsideSrc: number;
}

const SEVERITY_ORDER: readonly Severity[] = ["blocker", "major", "minor", "nit"];

export function findingId(path: string, line: number, rule: string, title: string): string {
  return createHash("sha1")
    .update(`${path}:${line}:${rule}:${normaliseTitle(title)}`)
    .digest("hex")
    .slice(0, 8);
}

export function countSeverities(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

export function verdictFor(counts: Record<Severity, number>): Verdict {
  if (counts.blocker >= 1 || counts.major >= 3) return "request_changes";
  if (counts.major >= 1) return "comment";
  if (counts.minor + counts.nit >= 1) return "comment";
  return "clean";
}

export function effortFor(input: EffortInput): 1 | 2 | 3 | 4 | 5 {
  const raw =
    input.changedLines / 60 +
    input.files * 0.4 +
    input.newFiles * 0.3 +
    (input.touchesSecurity || input.touchesMigration ? 1.5 : 0) +
    input.filesOutsideSrc * 0.5;
  const rounded = Math.floor(raw + 0.5);
  const clamped = Math.min(5, Math.max(1, rounded));
  return clamped as 1 | 2 | 3 | 4 | 5;
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((left, right) => {
    const severity =
      SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity);
    if (severity !== 0) return severity;
    if (left.path !== right.path) return left.path.localeCompare(right.path);
    return left.line - right.line;
  });
}

export function serialiseReport(report: ReviewReport, format: ReportFormat): string {
  return format === "json" ? JSON.stringify(report, null, 2) : toMarkdown(report);
}

function toMarkdown(report: ReviewReport): string {
  const counts = report.summary.counts;
  const heading = SEVERITY_ORDER.filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}${counts[severity] === 1 ? "" : "s"}`)
    .join(" · ");

  const lines: string[] = [
    `## shadow review — ${heading || "clean"}`,
    "",
    `> ${report.summary.oneLine}`,
    "",
    `**Effort ${report.summary.effort}/5** · ${report.diff.filesReviewed} files reviewed · ` +
      `${report.diff.filesSkipped.length} skipped` +
      (report.model === null ? " · deterministic tools only" : ` · \`${report.model.id}\``),
    "",
  ];

  if (report.walkthrough.files.length > 0) {
    lines.push("| File | What it does | Risk |", "| --- | --- | --- |");
    for (const file of report.walkthrough.files) {
      lines.push(`| \`${file.path}\` | ${file.purpose} | ${file.risk} |`);
    }
    lines.push("");
  }

  lines.push("```mermaid", report.walkthrough.diagram, "```", "");

  if (report.findings.length === 0) {
    lines.push("No findings from deterministic tools.", "");
  } else {
    for (const finding of report.findings) {
      lines.push(
        `**${finding.severity.toUpperCase()} · ${finding.category}** — ${finding.title}`,
        "",
        `\`${finding.path}:${finding.line}\` · \`${finding.rule}\` · evidence: ${finding.evidence}`,
        "",
        finding.body,
        "",
      );
    }
  }

  if (report.diff.filesSkipped.length > 0) {
    lines.push(
      `**Skipped:** ${report.diff.filesSkipped.map((file) => `${file.path} (${file.reason})`).join(", ")}`,
      "",
    );
  }

  if (report.diff.truncated.length > 0) {
    lines.push(
      `**Truncated:** ${report.diff.truncated
        .map((file) => `${file.path} — ${file.keptLines} of ${file.totalLines} lines kept`)
        .join(", ")}`,
      "",
    );
  }

  if (report.walkthrough.risks.length > 0) {
    lines.push("**Notes**", "");
    for (const risk of report.walkthrough.risks) lines.push(`- ${risk}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function normaliseTitle(title: string): string {
  return title.trim().toLowerCase();
}
