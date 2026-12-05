import type { ShadowConfig } from "./config.ts";
import { readDiff, type DiffFile, type SkippedFile, type TruncatedFile } from "./git.ts";
import type { ModelClient } from "./model.ts";
import { SYSTEM_PROMPT, buildUserPrompt } from "./prompt.ts";
import {
  countSeverities,
  effortFor,
  findingId,
  serialiseReport,
  sortFindings,
  verdictFor,
  type Category,
  type Confidence,
  type Finding,
  type ReportFormat,
  type ReviewReport,
  type Severity,
} from "./report.ts";
import { runTools, type ToolPaths } from "./tools.ts";
import { VERSION } from "./version.ts";

/**
 * Local review pipeline: git diff -> deterministic tools -> prompt -> model ->
 * validated report. Model output is untrusted: every finding is schema-checked
 * and anchored to a changed hunk before it can exist.
 */

export interface ReviewLocalOptions {
  cwd: string;
  config: ShadowConfig;
  modelClient: ModelClient;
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

export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelOutputError";
  }
}

export interface ParsedModelReview {
  oneLine: string;
  walkthrough: {
    files: ReviewReport["walkthrough"]["files"];
    diagram: string;
    risks: string[];
  };
  findings: Finding[];
  dropped: number;
}

const SECURITY_PATH = /(^|\/)(auth|security|crypto|secrets?)(\/|\.|$)/i;
const MIGRATION_PATH = /(^|\/)migrations?\//i;
const MAX_SUGGESTION_LINES = 12;

export async function reviewLocal(options: ReviewLocalOptions): Promise<ReviewLocalResult> {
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
  const toolFindings = filterFindings(tools.findings, options.config, suppressed);

  if (diff.files.length === 0) {
    const report = buildReport({
      files: diff.files,
      skipped: diff.skipped,
      truncated: diff.truncated,
      findings: [],
      target: diff,
      model: null,
      oneLine: diff.skipped.length > 0 ? "Nothing reviewable." : "No changes to review.",
      walkthroughFiles: [],
      diagram: diagramFor([], [], diff.skipped.length),
      risks: tools.notes,
    });
    if (format === "md") {
      const message =
        diff.skipped.length > 0
          ? `nothing reviewable: ${diff.skipped.length} files skipped (${diff.skipped
              .map((file) => file.path)
              .join(", ")})`
          : "nothing to review: working tree matches origin/main";
      return { code: 0, out: message, report };
    }
    return { code: 0, out: serialiseReport(report, format), report };
  }

  const prompt = buildUserPrompt({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    toolFindings,
    toolNotes: tools.notes,
    instructions: options.config.review.instructions,
    maxFindings: options.config.budget.maxInlineComments,
  });

  const response = await options.modelClient.complete({ system: SYSTEM_PROMPT, user: prompt });
  const parsed = parseModelReview(
    response.content,
    diff.files,
    options.config.budget.maxInlineComments,
  );
  const modelFindings = filterFindings(parsed.findings, options.config, suppressed);
  const findings = dedupe(sortFindings([...toolFindings, ...modelFindings]));

  const risks = [...parsed.walkthrough.risks, ...tools.notes];
  if (parsed.dropped > 0) {
    risks.push(
      `${parsed.dropped} model finding(s) dropped: invalid fields or outside the changed hunks.`,
    );
  }

  const report = buildReport({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    findings,
    target: diff,
    model: {
      id: response.model,
      provider: "opencode-go",
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
    },
    oneLine:
      parsed.oneLine.trim() !== ""
        ? parsed.oneLine
        : findings[0]?.title ?? "No findings from the review.",
    walkthroughFiles:
      parsed.walkthrough.files.length > 0
        ? parsed.walkthrough.files
        : walkthroughFilesFor(diff.files),
    diagram:
      parsed.walkthrough.diagram !== ""
        ? parsed.walkthrough.diagram
        : diagramFor(diff.files, findings, diff.skipped.length),
    risks,
  });

  return { code: 0, out: serialiseReport(report, format), report };
}

export function parseModelReview(
  content: string,
  files: readonly DiffFile[],
  maxFindings: number,
): ParsedModelReview {
  const root = extractJson(content);
  if (!isRecord(root)) throw new ModelOutputError("model output must be a JSON object");

  const summary = root.summary;
  if (!isRecord(summary) || typeof summary.oneLine !== "string") {
    throw new ModelOutputError("model output summary.oneLine must be a string");
  }

  const walkthrough = root.walkthrough;
  if (!isRecord(walkthrough)) {
    throw new ModelOutputError("model output walkthrough must be an object");
  }
  const walkthroughFiles = parseWalkthroughFiles(walkthrough.files, files);
  const diagram = typeof walkthrough.diagram === "string" ? sanitiseDiagram(walkthrough.diagram) : undefined;
  const risks = Array.isArray(walkthrough.risks)
    ? walkthrough.risks.filter((risk): risk is string => typeof risk === "string")
    : [];

  if (!Array.isArray(root.findings)) {
    throw new ModelOutputError("model output findings must be an array");
  }

  const byPath = new Map(files.map((file) => [file.path, file]));
  const findings: Finding[] = [];
  let dropped = 0;
  const cap = Math.max(0, maxFindings);

  for (const raw of root.findings) {
    if (findings.length >= cap) {
      dropped += 1;
      continue;
    }
    const finding = parseFinding(raw, byPath);
    if (finding === undefined) {
      dropped += 1;
      continue;
    }
    findings.push(finding);
  }

  return {
    oneLine: truncate(summary.oneLine.trim(), 120),
    walkthrough: {
      files: walkthroughFiles,
      diagram: diagram ?? "",
      risks,
    },
    findings,
    dropped,
  };
}

function parseFinding(
  raw: unknown,
  byPath: ReadonlyMap<string, DiffFile>,
): Finding | undefined {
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

  const title = cleanTitle(raw.title);
  if (title === "") return undefined;

  const startLine =
    typeof raw.startLine === "number" &&
    Number.isInteger(raw.startLine) &&
    raw.startLine >= 1 &&
    raw.startLine <= raw.line &&
    insideRanges(file, raw.startLine)
      ? raw.startLine
      : undefined;

  const suggestion = parseSuggestion(raw.suggestion, file);
  const evidence = typeof raw.evidence === "string" && raw.evidence.trim() !== ""
    ? raw.evidence.trim()
    : "model";
  const body = raw.body.trim() === "" ? title : raw.body;

  return {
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
    ...(suggestion === undefined ? {} : { suggestion }),
    confidence: raw.confidence,
  };
}

function parseSuggestion(
  raw: unknown,
  file: DiffFile,
): Finding["suggestion"] | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.startLine !== "number" ||
    typeof raw.line !== "number" ||
    typeof raw.replacement !== "string"
  ) {
    return undefined;
  }
  if (!Number.isInteger(raw.startLine) || !Number.isInteger(raw.line)) return undefined;
  if (raw.startLine < 1 || raw.line < raw.startLine) return undefined;
  if (!insideRanges(file, raw.startLine) || !insideRanges(file, raw.line)) return undefined;
  if (raw.replacement.split("\n").length > MAX_SUGGESTION_LINES) return undefined;
  return { startLine: raw.startLine, line: raw.line, replacement: raw.replacement };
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
    parsed.push({ path: entry.path, purpose: truncate(entry.purpose, 120), risk: entry.risk });
  }
  return parsed;
}

function filterFindings(
  findings: readonly Finding[],
  config: ShadowConfig,
  suppressed: ReadonlySet<string>,
): Finding[] {
  return findings.filter(
    (finding) =>
      config.review.rules[finding.rule] !== "off" && !suppressed.has(finding.rule),
  );
}

function buildReport(input: {
  files: readonly DiffFile[];
  skipped: readonly SkippedFile[];
  truncated: readonly TruncatedFile[];
  findings: readonly Finding[];
  target: { headSha: string; baseRef: string; mergeBase: string };
  model: ReviewReport["model"];
  oneLine: string;
  walkthroughFiles: ReviewReport["walkthrough"]["files"];
  diagram: string;
  risks: readonly string[];
}): ReviewReport {
  const counts = countSeverities(input.findings);
  const effort = effortFor({
    changedLines: input.files.reduce((sum, file) => sum + file.keptLines, 0),
    files: input.files.length,
    newFiles: input.files.filter((file) => file.status === "added").length,
    touchesSecurity: input.files.some((file) => SECURITY_PATH.test(file.path)),
    touchesMigration: input.files.some((file) => MIGRATION_PATH.test(file.path)),
    filesOutsideSrc: input.files.filter((file) => !file.path.startsWith("src/")).length,
  });

  return {
    version: 1,
    tool: { name: "shadow", version: VERSION },
    target: {
      mode: "local",
      headSha: input.target.headSha,
      baseRef: input.target.baseRef,
      mergeBase: input.target.mergeBase,
    },
    generatedAt: new Date().toISOString(),
    model: input.model,
    diff: {
      filesReviewed: input.files.length,
      filesSkipped: input.skipped.map((file) => ({ path: file.path, reason: file.reason })),
      truncated: input.truncated.map((file) => ({ ...file })),
    },
    summary: {
      verdict: verdictFor(counts),
      oneLine: truncate(input.oneLine, 120),
      effort,
      counts,
    },
    walkthrough: {
      files: [...input.walkthroughFiles],
      diagram: input.diagram,
      risks: [...input.risks],
    },
    findings: [...input.findings],
  };
}

function walkthroughFilesFor(files: readonly DiffFile[]): ReviewReport["walkthrough"]["files"] {
  return files.map((file) => ({
    path: file.path,
    purpose: purposeFor(file.path),
    risk: riskFor(file.path),
  }));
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

export function sanitiseDiagram(value: string): string | undefined {
  let diagram = value.trim();
  diagram = diagram.replace(/^```(?:mermaid)?\s*/i, "").replace(/```\s*$/i, "").trim();
  if (diagram === "" || diagram.includes("```")) return undefined;
  if (
    !/^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|journey|gantt|pie|mindmap|timeline)\b/.test(
      diagram,
    )
  ) {
    return undefined;
  }
  return diagram;
}

function extractJson(content: string): unknown {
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

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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
