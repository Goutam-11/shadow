import { SEVERITY_ORDER } from "./formulas.ts";
import type { Severity } from "./types.ts";

/** Small rendering helpers shared by the markdown and walkthrough serialisers. */

/** `2 majors · 1 nit`; the caller appends `clean` when this is empty. */
export function severityHeading(counts: Record<Severity, number>): string {
  return SEVERITY_ORDER.filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}${counts[severity] === 1 ? "" : "s"}`)
    .join(" · ");
}

/** The model's visible assessment, with `Label: text` lines bolded. */
export function assessmentLines(assessment: readonly string[] | undefined): string[] {
  if (assessment === undefined || assessment.length === 0) return [];
  const lines = ["**Assessment**", ""];
  for (const note of assessment) {
    const match = /^([A-Za-z][A-Za-z /-]{0,24}):\s*(.*)$/.exec(note);
    lines.push(match === null ? `- ${note}` : `- **${match[1]}:** ${match[2]}`);
  }
  lines.push("");
  return lines;
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** A markdown table cell cannot contain pipes, newlines or raw HTML. */
export function escapeTableCell(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`/g, "&#96;")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");
}
