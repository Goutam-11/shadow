import { DESCRIBE_MARKER } from "./markers.ts";
import { neutraliseMentions } from "./mentions.ts";
import type { ReviewReport } from "./types.ts";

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
  const why = neutraliseMentions(content.why.trim());
  const risk = neutraliseMentions(content.risk.trim());
  const rollback = neutraliseMentions(content.rollback.trim());
  const changed =
    content.whatChanged.length === 0
      ? ["- _none_"]
      : content.whatChanged.map((item) => `- ${neutraliseMentions(item)}`);
  return [
    DESCRIBE_MARKER,
    "# Why",
    "",
    why,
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
    `**Risk.** ${risk}`,
    "",
    `**Rollback.** ${rollback}`,
  ].join("\n");
}
