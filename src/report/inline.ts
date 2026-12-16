import { findingMarker } from "./markers.ts";
import { neutraliseMentions } from "./mentions.ts";
import type { Finding } from "./types.ts";

/** One inline review comment with the stable finding marker. */
export function renderInlineComment(finding: Finding): string {
  const parts = [
    `**${finding.severity} · ${finding.category}** — ${neutraliseMentions(finding.title)}`,
    "",
    neutraliseMentions(finding.body.trim()),
  ];
  if (finding.suggestion !== undefined) {
    parts.push("", "```suggestion", finding.suggestion.replacement, "```");
  }
  parts.push("", findingMarker(finding.id));
  return parts.join("\n");
}
