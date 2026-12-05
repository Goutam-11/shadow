import type { ShadowConfig } from "./config.ts";
import { readDiff, type DiffFile, type SkippedFile, type TruncatedFile } from "./git.ts";
import type { ModelClient } from "./model.ts";
import { SYSTEM_PROMPT, buildUserPrompt, type PriorFindingSummary } from "./prompt.ts";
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
import { runTools, type ToolOutcome, type ToolPaths } from "./tools.ts";
import { VERSION } from "./version.ts";

/**
 * Local review pipeline: git diff -> deterministic tools -> prompt -> model ->
 * validated report. Model output is untrusted: every finding is schema-checked
 * and anchored to a changed hunk before it can exist.
 */

export interface ReviewTarget {
  mode: "pr";
  owner: string;
  repo: string;
  number: number;
}

export interface ReviewLocalOptions {
  cwd: string;
  config: ShadowConfig;
  modelClient: ModelClient;
  baseRef?: string;
  staged?: boolean;
  format?: ReportFormat;
  suppress?: readonly string[];
  toolPaths?: ToolPaths;
  /** Present when the run is a GitHub PR review; the local CLI leaves it unset. */
  target?: ReviewTarget;
  /** PR title/body for intent checks; untrusted context. */
  prIntent?: { title: string; body: string };
  /** The walkthrough posted before this delta; untrusted, used to reconcile. */
  priorWalkthrough?: string;
  priorFindings?: readonly PriorFindingSummary[];
}

export interface ReviewDiagnostics {
  outcomes: readonly ToolOutcome[];
  /** Tools that actually ran (ok or failed), not ones skipped for lack of a manifest. */
  attempted: readonly ToolOutcome[];
  /** Every attempted tool crashed and nothing else can be trusted. */
  allAttemptedFailed: boolean;
  suggestionsDropped: number;
  /** Paths in this diff; only these can be reconciled as fixed on a delta. */
  changedPaths: readonly string[];
}

export interface ReviewLocalResult {
  code: number;
  out: string;
  report: ReviewReport;
  diagnostics: ReviewDiagnostics;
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
    assessment: string[];
  };
  findings: Finding[];
  dropped: number;
  suggestionsDropped: number;
  /** The model omitted walkthrough; the pipeline generates files and diagram. */
  walkthroughMissing: boolean;
}

interface ParsedFinding {
  finding: Finding;
  suggestionDropped: boolean;
}

const SECURITY_PATH = /(^|\/)(auth|security|crypto|secrets?)(\/|\.|$)/i;
const MIGRATION_PATH = /(^|\/)migrations?\//i;
const MAX_SUGGESTION_LINES = 12;
/** The model may report more than the inline noise cap; the rest go in the walkthrough. */
const MODEL_FINDING_CAP = 20;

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
  const attempted = tools.outcomes.filter((outcome) => outcome.status !== "skipped");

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
      ...(options.target === undefined ? {} : { pr: options.target }),
    });
    const diagnostics: ReviewDiagnostics = {
      outcomes: tools.outcomes,
      attempted,
      allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
      suggestionsDropped: 0,
      changedPaths: diff.files.map((file) => file.path),
    };
    if (format === "md") {
      const message =
        diff.skipped.length > 0
          ? `nothing reviewable: ${diff.skipped.length} files skipped (${diff.skipped
              .map((file) => file.path)
              .join(", ")})`
          : "nothing to review: working tree matches origin/main";
      return { code: 0, out: message, report, diagnostics };
    }
    return { code: 0, out: serialiseReport(report, format), report, diagnostics };
  }

  // `maxInlineComments` caps inline posting, not what the model may report: the
  // remainder belongs in the walkthrough (PLAN §6 noise cap).
  const findingCap = Math.max(MODEL_FINDING_CAP, options.config.budget.maxInlineComments);
  const prompt = buildUserPrompt({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    toolFindings,
    toolNotes: tools.notes,
    instructions: options.config.review.instructions,
    maxFindings: findingCap,
    ...(options.priorFindings === undefined ? {} : { priorFindings: options.priorFindings }),
    ...(options.prIntent === undefined ? {} : { prIntent: options.prIntent }),
    ...(options.priorWalkthrough === undefined
      ? {}
      : { priorWalkthrough: options.priorWalkthrough }),
  });

  const response = await options.modelClient.complete({ system: SYSTEM_PROMPT, user: prompt });
  const parsed = parseModelReview(response.content, diff.files, findingCap);
  const modelFindings = filterFindings(parsed.findings, options.config, suppressed);
  const findings = dedupe(sortFindings([...toolFindings, ...modelFindings]));

  const risks = [...parsed.walkthrough.risks, ...tools.notes];
  if (parsed.walkthroughMissing) {
    risks.push("the model omitted the walkthrough; files and diagram were generated from the diff");
  }
  if (parsed.dropped > 0) {
    risks.push(
      `${parsed.dropped} model finding(s) dropped: invalid fields or outside the changed hunks.`,
    );
  }
  if (parsed.suggestionsDropped > 0) {
    risks.push(
      `${parsed.suggestionsDropped} suggestion(s) dropped: the anchor did not match the new file, the replacement exceeded 12 lines, or indentation could not be restored. The finding is kept as prose.`,
    );
  }
  if (attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed")) {
    risks.push(
      `every enabled tool crashed (${attempted.map((outcome) => outcome.name).join(", ")}); nothing was machine-validated`,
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
    assessment: parsed.walkthrough.assessment,
    ...(options.target === undefined ? {} : { pr: options.target }),
  });

  const diagnostics: ReviewDiagnostics = {
    outcomes: tools.outcomes,
    attempted,
    allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
    suggestionsDropped: parsed.suggestionsDropped,
    changedPaths: diff.files.map((file) => file.path),
  };

  return { code: 0, out: serialiseReport(report, format), report, diagnostics };
}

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
  const risks = Array.isArray(walkthrough.risks)
    ? walkthrough.risks.filter((risk): risk is string => typeof risk === "string")
    : [];
  const assessment = Array.isArray(walkthrough.assessment)
    ? walkthrough.assessment
        .filter((note): note is string => typeof note === "string")
        .map((note) => truncate(note.trim(), 400))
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
    oneLine: truncate(summary.oneLine.trim(), 120),
    walkthrough: {
      files: walkthroughFiles,
      diagram: diagram ?? "",
      risks,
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

  const parsedSuggestion = parseSuggestion(raw.suggestion, file);
  const evidence = typeof raw.evidence === "string" && raw.evidence.trim() !== ""
    ? raw.evidence.trim()
    : "model";
  const body = raw.body.trim() === "" ? title : raw.body;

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
  pr?: ReviewTarget;
  model: ReviewReport["model"];
  oneLine: string;
  walkthroughFiles: ReviewReport["walkthrough"]["files"];
  diagram: string;
  risks: readonly string[];
  assessment?: readonly string[];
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
    target:
      input.pr === undefined
        ? {
            mode: "local",
            headSha: input.target.headSha,
            baseRef: input.target.baseRef,
            mergeBase: input.target.mergeBase,
          }
        : {
            mode: "pr",
            owner: input.pr.owner,
            repo: input.pr.repo,
            number: input.pr.number,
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
      oneLine: truncate(input.oneLine, 500),
      effort,
      counts,
    },
    walkthrough: {
      files: [...input.walkthroughFiles],
      diagram: input.diagram,
      risks: [...input.risks],
      assessment: [...(input.assessment ?? [])],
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
  const keyword = diagramKeyword(diagram);
  if (
    keyword === undefined ||
    !/^(?:flowchart|graph|sequenceDiagram|stateDiagram(?:-v2)?|erDiagram|classDiagram|journey|gantt|pie|mindmap|timeline)$/.test(
      keyword,
    )
  ) {
    return undefined;
  }
  return sanitiseMermaidLabels(diagram);
}

/**
 * Mermaid flowchart labels are not JavaScript: an unquoted `A[add(left, right)]`
 * is a parse error (`(` starts a round node). Walk the labels with a balanced
 * scanner (array subscripts, quoted pipes, nested brackets) and quote each one.
 * Sequence and other diagram types are left alone.
 */
export function sanitiseMermaidLabels(diagram: string): string {
  const keyword = diagramKeyword(diagram);
  if (keyword !== "flowchart" && keyword !== "graph") return diagram;

  return diagramLines(diagram)
    .map(({ line, kind }) => {
      if (kind !== "code") return line;
      const trimmed = line.trimStart();
      if (/^(?:style\b|classDef\b|linkStyle\b|click\b|subgraph\b|end\b|direction\b)/.test(trimmed)) {
        return line;
      }
      return quoteFlowchartLabels(line);
    })
    .join("\n");
}

type DiagramLineKind = "front" | "comment" | "code";

/** Split a diagram into front-matter, comment and code lines once. */
function diagramLines(diagram: string): Array<{ line: string; kind: DiagramLineKind }> {
  let inFrontMatter = false;
  let frontMatterClosed = false;
  let seenContent = false;

  return diagram.split("\n").map((line) => {
    const trimmed = line.trim();
    if (!seenContent && !inFrontMatter && !frontMatterClosed && trimmed === "---") {
      inFrontMatter = true;
      return { line, kind: "front" };
    }
    if (inFrontMatter) {
      if (trimmed === "---") {
        inFrontMatter = false;
        frontMatterClosed = true;
      }
      return { line, kind: "front" };
    }
    if (trimmed.startsWith("%%")) return { line, kind: "comment" };
    if (trimmed !== "") seenContent = true;
    return { line, kind: "code" };
  });
}

const MERMAID_SHAPES: ReadonlyArray<readonly [string, string]> = [
  ["((", "))"],
  ["[[", "]]"],
  ["{{", "}}"],
  ["([", "])"],
  ["[/", "/]"],
];

function quoteFlowchartLabels(line: string): string {
  let out = "";
  let index = 0;
  while (index < line.length) {
    const char = line[index] ?? "";
    if (char === '"') {
      const close = line.indexOf('"', index + 1);
      if (close < 0) {
        out += line.slice(index);
        break;
      }
      out += line.slice(index, close + 1);
      index = close + 1;
      continue;
    }

    if (char === "|") {
      const close = line.indexOf("|", index + 1);
      if (close >= 0) {
        out += `|${quoteMermaidLabel(line.slice(index + 1, close))}|`;
        index = close + 1;
        continue;
      }
    }

    const shape = MERMAID_SHAPES.find(([open]) => line.startsWith(open, index));
    if (shape !== undefined) {
      const [open, close] = shape;
      const closeIndex = findShapeClose(line, index, open, close);
      if (closeIndex >= 0) {
        out += `${open}${quoteMermaidLabel(line.slice(index + open.length, closeIndex))}${close}`;
        index = closeIndex + close.length;
        continue;
      }
    }

    if (char === "[" || char === "{" || char === "(") {
      const closer = char === "[" ? "]" : char === "{" ? "}" : ")";
      let depth = 0;
      let cursor = index;
      let inQuote = false;
      for (; cursor < line.length; cursor += 1) {
        const current = line[cursor] ?? "";
        if (current === '"') inQuote = !inQuote;
        if (inQuote) continue;
        if (current === char) depth += 1;
        else if (current === closer) {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (cursor < line.length) {
        out += `${char}${quoteMermaidLabel(line.slice(index + 1, cursor))}${closer}`;
        index = cursor + 1;
        continue;
      }
    }

    out += char;
    index += 1;
  }
  return out;
}

function diagramKeyword(diagram: string): string | undefined {
  const first = diagramLines(diagram).find(({ kind }) => kind === "code");
  return first?.line.trim().split(/\s+/)[0];
}

function findShapeClose(line: string, start: number, open: string, close: string): number {
  let depth = 1;
  let index = start + open.length;
  while (index < line.length) {
    if (line.startsWith(open, index)) {
      depth += 1;
      index += open.length;
      continue;
    }
    if (line.startsWith(close, index)) {
      depth -= 1;
      if (depth === 0) return index;
      index += close.length;
      continue;
    }
    index += 1;
  }
  return -1;
}

function quoteMermaidLabel(label: string): string {
  const trimmed = label.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed.replace(/"/g, "'")}"`;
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
