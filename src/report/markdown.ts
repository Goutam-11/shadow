import { assessmentLines, escapeTableCell, severityHeading } from "./text.ts";
import { neutraliseReportMentions } from "./mentions.ts";
import type { ReportFormat, ReviewReport } from "./types.ts";

/** Terminal/CLI markdown: unlike the walkthrough, findings are in the body. */
export function serialiseReport(report: ReviewReport, format: ReportFormat): string {
  const safe = neutraliseReportMentions(report);
  return format === "json" ? JSON.stringify(safe, null, 2) : toMarkdown(safe);
}

function toMarkdown(report: ReviewReport): string {
  const counts = report.summary.counts;
  const heading = severityHeading(counts) || "clean";

  const lines: string[] = [
    `## shadow review — ${heading}`,
    "",
    `> ${report.summary.oneLine}`,
    "",
    `**Effort ${report.summary.effort}/5** · ${report.diff.filesReviewed} files reviewed · ` +
      `${report.diff.filesSkipped.length} skipped` +
      (report.model === null ? " · deterministic tools only" : ` · \`${report.model.id}\``),
    "",
    `**Merge risk: ${report.summary.risk}**`,
    "",
    ...assessmentLines(report.walkthrough.assessment),
  ];

  if (report.walkthrough.files.length > 0) {
    lines.push("| File | What it does | Risk |", "| --- | --- | --- |");
    for (const file of report.walkthrough.files) {
      lines.push(
        `| \`${escapeTableCell(file.path)}\` | ${escapeTableCell(file.purpose)} | ${escapeTableCell(file.risk)} |`,
      );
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
