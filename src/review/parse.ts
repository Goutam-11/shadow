import type { ShadowConfig } from "../config.ts";
import type { DiffFile } from "../git.ts";
import {
  findingId,
  neutraliseMentions,
  type Category,
  type Confidence,
  type Finding,
  type ReviewReport,
  type Severity,
} from "../report.ts";
import { sanitiseDiagram } from "./mermaid.ts";
import { truncate } from "./text.ts";
import { ModelOutputError, type ParsedFinding, type ParsedModelReview } from "./types.ts";

/**
 * Untrusted model output: parse the JSON, schema-check it, and anchor every
 * finding to a changed hunk. Nothing here posts or formats a report.
 */

const MAX_SUGGESTION_LINES = 12;

export function parseModelReview(
  content: string,
  files: readonly DiffFile[],
  maxFindings: number,
): ParsedModelReview {
  const root = extractModelJson(content);
  if (!isRecord(root)) throw new ModelOutputError("model output must be a JSON object");

  const summary = root.summary;
  if (!isRecord(summary) || typeof summary.oneLine !== "string") {
    throw new ModelOutputError("model output summary.oneLine must be a string");
  }

  const walkthroughMissing = !isRecord(root.walkthrough);
  const walkthrough = isRecord(root.walkthrough) ? root.walkthrough : {};
  const walkthroughFiles = parseWalkthroughFiles(walkthrough.files, files);
  const diagram = typeof walkthrough.diagram === "string" ? sanitiseDiagram(walkthrough.diagram) : undefined;
  // walkthrough.risks is pipeline-owned (tool notes and warnings). Model text
  // is never accepted into the Checks section, even if the model emits risks.
  const assessment = Array.isArray(walkthrough.assessment)
    ? walkthrough.assessment
        .filter((note): note is string => typeof note === "string")
        .map((note) => truncate(neutraliseMentions(note.trim()), 400))
        .filter((note) => note !== "")
        .slice(0, 8)
    : [];

  if (!Array.isArray(root.findings)) {
    throw new ModelOutputError("model output findings must be an array");
  }

  const byPath = new Map(files.map((file) => [file.path, file]));
  const findings: Finding[] = [];
  let dropped = 0;
  let suggestionsDropped = 0;
  const cap = Math.max(0, maxFindings);

  for (const raw of root.findings) {
    if (findings.length >= cap) {
      dropped += 1;
      continue;
    }
    const parsedFinding = parseFinding(raw, byPath);
    if (parsedFinding === undefined) {
      dropped += 1;
      continue;
    }
    if (parsedFinding.suggestionDropped) suggestionsDropped += 1;
    findings.push(parsedFinding.finding);
  }

  return {
    oneLine: truncate(neutraliseMentions(summary.oneLine.trim()), 120),
    walkthrough: {
      files: walkthroughFiles,
      diagram: diagram ?? "",
      risks: [],
      assessment,
    },
    findings,
    dropped,
    suggestionsDropped,
    walkthroughMissing,
  };
}

function parseFinding(
  raw: unknown,
  byPath: ReadonlyMap<string, DiffFile>,
): ParsedFinding | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.rule !== "string" || raw.rule.trim() === "") return undefined;
  if (!isSeverity(raw.severity) || !isCategory(raw.category) || !isConfidence(raw.confidence)) {
    return undefined;
  }
  if (raw.side !== "RIGHT") return undefined;
  if (typeof raw.path !== "string" || typeof raw.line !== "number") return undefined;
  if (!Number.isInteger(raw.line) || raw.line < 1) return undefined;
  if (typeof raw.title !== "string" || typeof raw.body !== "string") return undefined;

  const file = byPath.get(raw.path);
  if (file === undefined || !insideRanges(file, raw.line)) return undefined;

  const title = cleanTitle(neutraliseMentions(raw.title));
  if (title === "") return undefined;

  const startLine =
    typeof raw.startLine === "number" &&
    Number.isInteger(raw.startLine) &&
    raw.startLine >= 1 &&
    raw.startLine <= raw.line &&
    insideRanges(file, raw.startLine)
      ? raw.startLine
      : undefined;

  const parsedSuggestion = parseSuggestion(raw.suggestion, file);
  const evidence = typeof raw.evidence === "string" && raw.evidence.trim() !== ""
    ? neutraliseMentions(raw.evidence.trim())
    : "model";
  const body = raw.body.trim() === "" ? title : neutraliseMentions(raw.body);

  return {
    finding: {
      id: findingId(raw.path, raw.rule, title),
      rule: raw.rule,
      severity: raw.severity,
      category: raw.category,
      path: raw.path,
      line: raw.line,
      ...(startLine === undefined ? {} : { startLine }),
      side: "RIGHT",
      title,
      body,
      evidence,
      ...(parsedSuggestion.suggestion === undefined ? {} : { suggestion: parsedSuggestion.suggestion }),
      confidence: raw.confidence,
    },
    suggestionDropped: parsedSuggestion.dropped,
  };
}

/**
 * A committable suggestion is only useful when GitHub can apply it: the anchor
 * must exist in the new file, span one changed hunk, and stay within 12 lines.
 * A replacement that lost its indentation is reindented; one that cannot be
 * safely reindented becomes prose (issue #7).
 */
function parseSuggestion(
  raw: unknown,
  file: DiffFile,
): { suggestion: Finding["suggestion"] | undefined; dropped: boolean } {
  if (raw === undefined || raw === null) return { suggestion: undefined, dropped: false };
  if (!isRecord(raw)) return { suggestion: undefined, dropped: true };
  if (
    typeof raw.startLine !== "number" ||
    typeof raw.line !== "number" ||
    typeof raw.replacement !== "string"
  ) {
    return { suggestion: undefined, dropped: true };
  }
  if (!Number.isInteger(raw.startLine) || !Number.isInteger(raw.line)) {
    return { suggestion: undefined, dropped: true };
  }
  const suggestionStart = raw.startLine;
  const suggestionEnd = raw.line;
  if (suggestionStart < 1 || suggestionEnd < suggestionStart) {
    return { suggestion: undefined, dropped: true };
  }
  if (suggestionEnd - suggestionStart + 1 > MAX_SUGGESTION_LINES) {
    return { suggestion: undefined, dropped: true };
  }

  const contentLines = file.content === "" ? [] : file.content.replace(/\n$/, "").split("\n");
  if (suggestionEnd > contentLines.length) return { suggestion: undefined, dropped: true };

  // Multi-line suggestions must sit inside one contiguous changed hunk; GitHub
  // rejects a range that crosses two hunks or an unchanged gap.
  const range = file.ranges.find(
    (candidate) => suggestionStart >= candidate.start && suggestionStart <= candidate.end,
  );
  if (range === undefined || suggestionEnd > range.end) {
    return { suggestion: undefined, dropped: true };
  }

  const reindented = reindentReplacement(raw.replacement, contentLines[suggestionStart - 1] ?? "");
  if (reindented === undefined) return { suggestion: undefined, dropped: true };

  return {
    suggestion: { startLine: suggestionStart, line: suggestionEnd, replacement: reindented },
    dropped: false,
  };
}

/**
 * Keep the file's indentation when the model dropped or added it. Returns
 * `undefined` when the replacement cannot be reindented safely.
 */
export function reindentReplacement(replacement: string, anchorLine: string): string | undefined {
  if (replacement === "") return "";
  if (replacement.includes("\u0000")) return undefined;
  if (replacement.includes("```")) return undefined;

  const lines = replacement.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MAX_SUGGESTION_LINES) return undefined;

  const expected = leadingWhitespace(anchorLine);
  const actual = leadingWhitespace(lines.find((line) => line.trim() !== "") ?? "");

  if (actual === expected) return lines.join("\n");

  let prefix: string;
  let remove = "";
  if (actual.startsWith(expected)) {
    // Over-indented: strip the extra common prefix.
    remove = actual.slice(expected.length);
    prefix = "";
  } else if (expected.startsWith(actual)) {
    // Under-indented: add the missing prefix.
    prefix = expected.slice(actual.length);
  } else {
    return undefined;
  }

  const shifted: string[] = [];
  for (const line of lines) {
    if (line === "") {
      shifted.push("");
      continue;
    }
    if (!line.startsWith(remove)) return undefined;
    shifted.push(`${prefix}${line.slice(remove.length)}`);
  }
  return shifted.join("\n");
}

function leadingWhitespace(value: string): string {
  return /^[ \t]*/.exec(value)?.[0] ?? "";
}

function parseWalkthroughFiles(
  raw: unknown,
  files: readonly DiffFile[],
): ReviewReport["walkthrough"]["files"] {
  if (!Array.isArray(raw)) return [];
  const byPath = new Map(files.map((file) => [file.path, file]));
  const parsed: ReviewReport["walkthrough"]["files"] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.path !== "string" || !byPath.has(entry.path) || seen.has(entry.path)) continue;
    if (typeof entry.purpose !== "string") continue;
    if (entry.risk !== "low" && entry.risk !== "medium" && entry.risk !== "high") continue;
    seen.add(entry.path);
    parsed.push({
      path: entry.path,
      purpose: truncate(neutraliseMentions(entry.purpose), 120),
      risk: entry.risk,
    });
  }
  return parsed;
}

export function filterFindings(
  findings: readonly Finding[],
  config: ShadowConfig,
  suppressed: ReadonlySet<string>,
): Finding[] {
  return findings.filter(
    (finding) =>
      config.review.rules[finding.rule] !== "off" && !suppressed.has(finding.rule),
  );
}

export function extractModelJson(content: string): unknown {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1] !== undefined) {
      try {
        return JSON.parse(fenced[1]);
      } catch {
        // fall through to the typed error
      }
    }
  }
  throw new ModelOutputError("model output was not valid JSON");
}

function insideRanges(file: DiffFile, line: number): boolean {
  return file.ranges.some((range) => line >= range.start && line <= range.end);
}

function cleanTitle(value: string): string {
  const title = value.trim().replace(/\.$/, "");
  return truncate(title, 90);
}

function isSeverity(value: unknown): value is Severity {
  return value === "blocker" || value === "major" || value === "minor" || value === "nit";
}

function isCategory(value: unknown): value is Category {
  return (
    value === "bug" ||
    value === "security" ||
    value === "perf" ||
    value === "maintainability" ||
    value === "style" ||
    value === "docs" ||
    value === "test"
  );
}

function isConfidence(value: unknown): value is Confidence {
  return value === "high" || value === "medium" || value === "low";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
