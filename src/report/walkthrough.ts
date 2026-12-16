import { brandLine } from "./markers.ts";
import {
  neutraliseFindingMentions,
  neutraliseMentions,
  neutraliseReportMentions,
} from "./mentions.ts";
import { assessmentLines, severityHeading, shortSha } from "./text.ts";
import type { ReviewReport, WalkthroughDelta, WalkthroughExtras } from "./types.ts";

/** Keep a noisy tool run from pushing the walkthrough past GitHub's 65,536-char limit. */
export const MAX_WALKTHROUGH_FINDINGS = 50;
export const MAX_WALKTHROUGH_CHARS = 60_000;
export const WALKTHROUGH_TRUNCATED = "walkthrough truncated";

/**
 * The walkthrough comment. Unlike the CLI's markdown, findings stay out of the
 * body: they are posted inline. Only findings that could not be posted inline,
 * or that exceeded the noise cap, appear here.
 */
export function renderWalkthrough(reportInput: ReviewReport, extrasInput: WalkthroughExtras): string {
  const report = neutraliseReportMentions(reportInput);
  const extras: WalkthroughExtras = {
    ...extrasInput,
    ...(extrasInput.extraFindings === undefined
      ? {}
      : { extraFindings: extrasInput.extraFindings.map(neutraliseFindingMentions) }),
    ...(extrasInput.inlineFailures === undefined
      ? {}
      : { inlineFailures: extrasInput.inlineFailures.map(neutraliseFindingMentions) }),
    ...(extrasInput.warnings === undefined
      ? {}
      : { warnings: extrasInput.warnings.map((warning) => neutraliseMentions(warning)) }),
  };
  const counts = report.summary.counts;
  const heading = severityHeading(counts) || "clean";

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
        : ` · \`${report.model.id}\` · ${formatTokens(report.model.inputTokens)} in / ${formatTokens(report.model.outputTokens)} out` +
          (report.model.requests === undefined
            ? ""
            : ` · ${report.model.requests} model request${report.model.requests === 1 ? "" : "s"}`)),
    "",
    `**Merge risk: ${report.summary.risk}**`,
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
    const shown = extras.extraFindings.slice(0, MAX_WALKTHROUGH_FINDINGS);
    const omitted = extras.extraFindings.length - shown.length;
    lines.push(
      `<details><summary>${extras.extraFindings.length} more finding${extras.extraFindings.length === 1 ? "" : "s"} (not posted inline)</summary>`,
      "",
      "| Severity | Location | Finding | Why it matters |",
      "| --- | --- | --- | --- |",
      ...shown.map(
        (finding) =>
          `| ${finding.severity} | \`${finding.path}:${finding.line}\` | ${escapeCell(finding.title)} | ${escapeCell(clip(finding.body.replace(/\s+/g, " ").trim(), 180))} |`,
      ),
      ...(omitted > 0
        ? [
            `| … | — | ${omitted} more finding${omitted === 1 ? "" : "s"} not listed; see the check annotations. | — |`,
          ]
        : []),
      "",
      "</details>",
      "",
    );
  }

  if (extras.inlineFailures !== undefined && extras.inlineFailures.length > 0) {
    const shown = extras.inlineFailures.slice(0, MAX_WALKTHROUGH_FINDINGS);
    const omitted = extras.inlineFailures.length - shown.length;
    lines.push(
      `**${extras.inlineFailures.length} inline comment${extras.inlineFailures.length === 1 ? "" : "s"} could not be posted.** The findings are listed here so none are lost.`,
      "",
      ...shown.map(
        (finding) =>
          `- **${finding.severity}** \`${finding.path}:${finding.line}\` — ${finding.title}\n  ${clip(finding.body, 600).replace(/\n/g, "\n  ")}`,
      ),
      ...(omitted > 0
        ? [`- … and ${omitted} more inline failure${omitted === 1 ? "" : "s"}; see the check annotations.`]
        : []),
      "",
    );
  }

  lines.push("<sub>Reply `@shadow review` to re-run.</sub>");
  const rendered = lines.join("\n").trimEnd();
  if (rendered.length <= MAX_WALKTHROUGH_CHARS) return rendered;
  const count = report.findings.length;
  const suffix = `\n\n_${WALKTHROUGH_TRUNCATED}; ${count} finding${count === 1 ? "" : "s"} on the check._`;
  // Leave room for closing a cut-off code fence or <details> block so the
  // truncated comment is still well-formed markdown.
  const limit = Math.max(0, MAX_WALKTHROUGH_CHARS - suffix.length - 128);
  const cut = rendered.lastIndexOf("\n", limit);
  const body = rendered.slice(0, cut > 0 ? cut : limit).trimEnd();
  const fenceCount = (body.match(/^```/gm) ?? []).length;
  const openDetails = (body.match(/<details>/g) ?? []).length;
  const closeDetails = (body.match(/<\/details>/g) ?? []).length;
  const closers = [
    ...(fenceCount % 2 === 1 ? ["```"] : []),
    ...Array.from({ length: Math.max(0, openDetails - closeDetails) }, () => "</details>"),
  ];
  return `${body}${closers.length > 0 ? `\n${closers.join("\n")}` : ""}${suffix}`;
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

/** `1.2k` for thousands, so the header line stays short. */
function formatTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** A markdown table cell cannot contain pipes, newlines or raw HTML. */
function escapeCell(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "&#96;")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
