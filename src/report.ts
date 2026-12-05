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
  /** sha1(`${path}:${rule}:${normalise(title)}`).slice(0, 8); line is mutable metadata. */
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
    /** <= 500 chars: the verdict and the main reason. */
    oneLine: string;
    effort: 1 | 2 | 3 | 4 | 5;
    counts: Record<Severity, number>;
  };
  walkthrough: {
    files: Array<{ path: string; purpose: string; risk: "low" | "medium" | "high" }>;
    /** One mermaid block, no fences inside. */
    diagram: string;
    /** Tool notes and pipeline warnings; the model's assessment is separate. */
    risks: string[];
    /** Model's visible assessment: Change/Security/Correctness/Tests/Not verified. */
    assessment?: string[];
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

export function findingId(path: string, rule: string, title: string): string {
  return createHash("sha1")
    .update(`${path}:${rule}:${normaliseTitle(title)}`)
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

/**
 * Markers are the state store (D11). They are part of the GitHub interface and
 * therefore live with the serialisers, which are the only code allowed to
 * produce comment bodies.
 */
export const REVIEW_MARKER_PREFIX = "<!-- shadow:review v1 sha=";
export const ERROR_MARKER_PREFIX = "<!-- shadow:error v1 sha=";
export const FINDING_MARKER_PREFIX = "<!-- shadow:f=";
export const FIXED_MARKER_PREFIX = "<!-- shadow:fixed sha=";
export const DESCRIBE_MARKER = "<!-- shadow:describe -->";
export const SHADOW_LOGO_URL =
  "https://raw.githubusercontent.com/Goutam-11/shadow/main/assets/shadow-mark.svg";

/** One brand line for every comment type. */
export function brandLine(): string {
  return `<img src="${SHADOW_LOGO_URL}" width="16" height="16" alt=""> **shadow**`;
}

export function reviewMarker(headSha: string): string {
  return `${REVIEW_MARKER_PREFIX}${headSha} -->`;
}

export function errorMarker(headSha: string): string {
  return `${ERROR_MARKER_PREFIX}${headSha} -->`;
}

export function findingMarker(id: string): string {
  return `${FINDING_MARKER_PREFIX}${id} -->`;
}

export function fixedMarker(headSha: string): string {
  return `${FIXED_MARKER_PREFIX}${headSha} -->`;
}

export interface WalkthroughDelta {
  kind: "delta" | "full";
  commits?: number;
  since?: string;
  reason?: "force-push" | "rerun" | "initial";
}

export interface WalkthroughExtras {
  marker: string;
  delta?: WalkthroughDelta;
  /** Findings whose inline post failed; listed so they are never lost. */
  inlineFailures?: readonly Finding[];
  /** Findings past the inline noise cap, listed collapsed. */
  extraFindings?: readonly Finding[];
  warnings?: readonly string[];
}

/**
 * The walkthrough comment. Unlike the CLI's markdown, findings stay out of the
 * body: they are posted inline. Only findings that could not be posted inline,
 * or that exceeded the noise cap, appear here.
 */
export function renderWalkthrough(report: ReviewReport, extras: WalkthroughExtras): string {
  const counts = report.summary.counts;
  const heading =
    SEVERITY_ORDER.filter((severity) => counts[severity] > 0)
      .map((severity) => `${counts[severity]} ${severity}${counts[severity] === 1 ? "" : "s"}`)
      .join(" · ") || "clean";

  const lines: string[] = [
    extras.marker,
    brandLine(),
    "",
    `## shadow review — ${heading}`,
    "",
    `> ${report.summary.oneLine}`,
    "",
    `**Effort ${report.summary.effort}/5** · ${report.diff.filesReviewed} files reviewed · ` +
      `${report.diff.filesSkipped.length} skipped` +
      (report.model === null
        ? " · deterministic tools only"
        : ` · \`${report.model.id}\` · ${formatTokens(report.model.inputTokens)} in / ${formatTokens(report.model.outputTokens)} out`),
    "",
  ];

  if (extras.delta !== undefined) lines.push(deltaLine(extras.delta), "");
  lines.push(...assessmentLines(report.walkthrough.assessment));

  if (report.walkthrough.files.length > 0) {
    lines.push(
      `<details><summary>Walkthrough — ${report.walkthrough.files.length} file${report.walkthrough.files.length === 1 ? "" : "s"}</summary>`,
      "",
      "| File | What it does | Risk |",
      "| --- | --- | --- |",
    );
    for (const file of report.walkthrough.files) {
      lines.push(`| \`${file.path}\` | ${escapeCell(file.purpose)} | ${file.risk} |`);
    }
    lines.push("", "```mermaid", report.walkthrough.diagram, "```", "");
    if (report.diff.filesSkipped.length > 0) {
      lines.push(
        `**Skipped:** ${report.diff.filesSkipped
          .map((file) => `${file.path} (${file.reason})`)
          .join(", ")}`,
        "",
      );
    }
    if (report.diff.truncated.length > 0) {
      lines.push(
        `**Truncated:** ${report.diff.truncated
          .map((file) => `${file.path} — ${file.keptLines} of ${file.totalLines} changed lines kept`)
          .join(", ")}`,
        "",
      );
    }
    if (report.walkthrough.risks.length > 0) {
      lines.push("**Checks**", "", ...report.walkthrough.risks.map((risk) => `- ${risk}`), "");
    }
    lines.push("</details>", "");
  } else {
    // The mermaid block is always present, even for a docs-only diff.
    lines.push("```mermaid", report.walkthrough.diagram, "```", "");
  }

  if (extras.warnings !== undefined && extras.warnings.length > 0) {
    lines.push("**Warnings**", "", ...extras.warnings.map((warning) => `- ${warning}`), "");
  }

  if (extras.extraFindings !== undefined && extras.extraFindings.length > 0) {
    lines.push(
      `<details><summary>${extras.extraFindings.length} more finding${extras.extraFindings.length === 1 ? "" : "s"} (not posted inline)</summary>`,
      "",
      "| Severity | Location | Finding | Why it matters |",
      "| --- | --- | --- | --- |",
      ...extras.extraFindings.map(
        (finding) =>
          `| ${finding.severity} | \`${finding.path}:${finding.line}\` | ${escapeCell(finding.title)} | ${escapeCell(clip(finding.body.replace(/\s+/g, " ").trim(), 180))} |`,
      ),
      "",
      "</details>",
      "",
    );
  }

  if (extras.inlineFailures !== undefined && extras.inlineFailures.length > 0) {
    lines.push(
      `**${extras.inlineFailures.length} inline comment${extras.inlineFailures.length === 1 ? "" : "s"} could not be posted.** The findings are listed here so none are lost.`,
      "",
      ...extras.inlineFailures.map(
        (finding) =>
          `- **${finding.severity}** \`${finding.path}:${finding.line}\` — ${finding.title}\n  ${finding.body.replace(/\n/g, "\n  ")}`,
      ),
      "",
    );
  }

  lines.push("<sub>Reply `@shadow review` to re-run.</sub>");
  return lines.join("\n").trimEnd();
}

/** One inline review comment with the stable finding marker. */
export function renderInlineComment(finding: Finding): string {
  const parts = [`**${finding.severity} · ${finding.category}** — ${finding.title}`, "", finding.body.trim()];
  if (finding.suggestion !== undefined) {
    parts.push("", "```suggestion", finding.suggestion.replacement, "```");
  }
  parts.push("", findingMarker(finding.id));
  return parts.join("\n");
}

export interface DescribeContent {
  why: string;
  whatChanged: readonly string[];
  diagram: string;
  risk: string;
  rollback: string;
}

export interface DescribeOutput {
  version: 1;
  marker: typeof DESCRIBE_MARKER;
  generatedAt: string;
  model: ReviewReport["model"];
  sections: DescribeContent;
  /** Always the placeholder row: the model does not invent validation results. */
  validation: Array<{ check: string; command: string; result: string }>;
  body: string;
}

/**
 * The PR-body serialiser. `validation` is deliberately not an input: F5 says
 * the table is emitted empty so the author fills it with real commands.
 */
export function renderDescribeBody(content: DescribeContent): string {
  const changed =
    content.whatChanged.length === 0
      ? ["- _none_"]
      : content.whatChanged.map((item) => `- ${item}`);
  return [
    DESCRIBE_MARKER,
    "# Why",
    "",
    content.why.trim(),
    "",
    "# What changed",
    "",
    ...changed,
    "",
    "# Visuals",
    "",
    "```mermaid",
    content.diagram,
    "```",
    "",
    "# Validation and proof",
    "",
    "| Check | Command | Result |",
    "| --- | --- | --- |",
    "| _to fill_ | _to fill_ | _to fill_ |",
    "",
    "# Risk and rollback",
    "",
    `**Risk.** ${content.risk.trim()}`,
    "",
    `**Rollback.** ${content.rollback.trim()}`,
  ].join("\n");
}

export function renderFailureComment(input: { headSha: string; message: string }): string {
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow could not review this PR",
    "",
    `> ${input.message}`,
    "",
    "Nothing was checked. Fix the failure and push again, or reply `@shadow review`.",
  ].join("\n");
}

export function renderResolvedFailureComment(input: {
  headSha: string;
  resolvedSha: string;
}): string {
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow recovered",
    "",
    `The previous failure was resolved by the review at \`${shortSha(input.resolvedSha)}\`.`,
  ].join("\n");
}

export function renderPartialFailureComment(input: {
  headSha: string;
  failed: number;
  total: number;
}): string {
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow reviewed this PR with partial posting",
    "",
    `> ${input.failed} of ${input.total} inline comments could not be posted. Nothing else is wrong; the findings are listed in the walkthrough.`,
  ].join("\n");
}

function deltaLine(delta: WalkthroughDelta): string {
  if (delta.kind === "delta") {
    const noun = delta.commits === 1 ? "commit" : "commits";
    return `_Reviewed ${delta.commits ?? 0} new ${noun} since \`${shortSha(delta.since ?? "")}\`._`;
  }
  if (delta.reason === "force-push") {
    return `_Previous reviewed SHA \`${shortSha(delta.since ?? "")}\` is not an ancestor of HEAD (force-push). Reviewed the full merge-base diff._`;
  }
  if (delta.reason === "rerun") return "_Re-ran the full diff for this commit._";
  return "_Reviewed the full merge-base diff._";
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function assessmentLines(assessment: readonly string[] | undefined): string[] {
  if (assessment === undefined || assessment.length === 0) return [];
  const lines = ["**Assessment**", ""];
  for (const note of assessment) {
    const match = /^([A-Za-z][A-Za-z /-]{0,24}):\s*(.*)$/.exec(note);
    lines.push(match === null ? `- ${note}` : `- **${match[1]}:** ${match[2]}`);
  }
  lines.push("");
  return lines;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function escapeCell(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "&#96;")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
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
    ...assessmentLines(report.walkthrough.assessment),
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
    lines.push("**Checks**", "");
    for (const risk of report.walkthrough.risks) lines.push(`- ${risk}`);
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function normaliseTitle(title: string): string {
  return title.trim().toLowerCase();
}
