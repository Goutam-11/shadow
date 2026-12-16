import type { ShadowConfig } from "../config.ts";
import { readDiff, type DiffFile } from "../git.ts";
import type { ModelClient } from "../model.ts";
import { ASK_SYSTEM_PROMPT, DESCRIBE_SYSTEM_PROMPT, buildAskPrompt, buildDescribePrompt } from "../prompt.ts";
import {
  DESCRIBE_MARKER,
  neutraliseMentions,
  renderDescribeBody,
  type DescribeContent,
  type DescribeOutput,
} from "../report.ts";
import { extractModelJson, sanitiseDiagram } from "../review.ts";

/**
 * Describe pipeline (F5): same diff acquisition as a review, a different model
 * contract. The model never supplies the validation table; it is always the
 * placeholder row so the author fills it with real output.
 */

export interface DescribeOptions {
  cwd: string;
  config: ShadowConfig;
  modelClient: ModelClient;
  baseRef?: string;
  staged?: boolean;
  format?: "md" | "json";
}

export interface DescribeResult {
  code: number;
  out: string;
  output: DescribeOutput;
  changedPaths: string[];
}

export interface AskOptions {
  cwd: string;
  config: ShadowConfig;
  modelClient: ModelClient;
  question: string;
  baseRef?: string;
}

export interface AskResult {
  answer: string;
  changedPaths: string[];
}

export async function askLocal(options: AskOptions): Promise<AskResult> {
  const diff = readDiff({
    cwd: options.cwd,
    ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
    ignore: options.config.review.ignore,
    allowEnv: options.config.review.allowEnv,
  });
  const prompt = buildAskPrompt({
    question: options.question,
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
  });
  const response = await options.modelClient.complete({
    system: ASK_SYSTEM_PROMPT,
    user: prompt,
  });
  const answer = cleanAnswer(response.content);
  if (answer === "") throw new DescribeOutputError("the model returned an empty answer");
  return { answer, changedPaths: diff.files.map((file) => file.path) };
}

/** Plain text, no pings: an @-mention from a malicious diff must not notify anyone. */
export function cleanAnswer(value: string): string {
  return neutraliseMentions(value.trim()).slice(0, 4_000);
}

export class DescribeOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DescribeOutputError";
  }
}

const MAX_WHY = 1_200;
const MAX_BULLET = 200;
const MAX_RISK = 800;
const MAX_BULLETS = 10;

export async function describeLocal(options: DescribeOptions): Promise<DescribeResult> {
  const format = options.format ?? "md";
  const diff = readDiff({
    cwd: options.cwd,
    ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
    ...(options.staged === undefined ? {} : { staged: options.staged }),
    ignore: options.config.review.ignore,
    allowEnv: options.config.review.allowEnv,
  });
  const changedPaths = diff.files.map((file) => file.path);

  if (diff.files.length === 0) {
    const sections: DescribeContent = {
      why: "No reviewable changes.",
      whatChanged: [],
      diagram: fallbackDiagram([]),
      risk: "Nothing to risk: no reviewable files.",
      rollback: "Nothing to roll back.",
    };
    const output = buildOutput(sections, null);
    const message =
      diff.skipped.length > 0
        ? `nothing to describe: ${diff.skipped.length} files skipped (${diff.skipped.map((file) => file.path).join(", ")})`
        : "nothing to describe: working tree matches origin/main";
    return {
      code: 0,
      out: format === "json" ? JSON.stringify(output, null, 2) : message,
      output,
      changedPaths,
    };
  }

  const prompt = buildDescribePrompt({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    instructions: options.config.review.instructions,
  });
  const response = await options.modelClient.complete({
    system: DESCRIBE_SYSTEM_PROMPT,
    user: prompt,
  });
  const parsed = parseDescribeContent(response.content);
  const sections: DescribeContent = {
    ...parsed,
    diagram:
      sanitiseDiagram(parsed.diagram) ??
      fallbackDiagram(diff.files),
  };
  const output = buildOutput(sections, {
    id: response.model,
    provider: "opencode-go",
    inputTokens: response.usage.inputTokens,
    outputTokens: response.usage.outputTokens,
  });

  return {
    code: 0,
    out: format === "json" ? JSON.stringify(output, null, 2) : output.body,
    output,
    changedPaths,
  };
}

export function parseDescribeContent(content: string): DescribeContent {
  const root = extractModelJson(content);
  if (!isRecord(root)) throw new DescribeOutputError("describe output must be a JSON object");

  const why = textField(root, "why", MAX_WHY);
  if (why === undefined) throw new DescribeOutputError("describe output needs a non-empty why");
  const risk = textField(root, "risk", MAX_RISK) ?? "Risk not stated.";
  const rollback = textField(root, "rollback", MAX_RISK) ?? "Rollback not stated.";
  const diagram = typeof root.diagram === "string" ? root.diagram : "";
  const whatChanged = Array.isArray(root.whatChanged)
    ? root.whatChanged
        .filter((item): item is string => typeof item === "string" && item.trim() !== "")
        .slice(0, MAX_BULLETS)
        .map((item) => clip(neutraliseMentions(item.trim()), MAX_BULLET))
    : [];

  if (whatChanged.length === 0) {
    throw new DescribeOutputError("describe output needs at least one whatChanged bullet");
  }

  return { why, whatChanged, diagram, risk, rollback };
}

function buildOutput(content: DescribeContent, model: DescribeOutput["model"]): DescribeOutput {
  return {
    version: 1,
    marker: DESCRIBE_MARKER,
    generatedAt: new Date().toISOString(),
    model,
    sections: content,
    validation: [{ check: "_to fill_", command: "_to fill_", result: "_to fill_" }],
    body: renderDescribeBody(content),
  };
}

function fallbackDiagram(files: readonly DiffFile[]): string {
  const lines = ["flowchart LR"];
  const shown = files.slice(0, 6);
  shown.forEach((file, index) => {
    lines.push(`  F${index}["${file.path.replace(/"/g, "'")}"] --> D["diff"]`);
  });
  lines.push(`  D --> P["PR body"]`);
  return lines.join("\n");
}

function textField(record: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = record[key];
  if (typeof value !== "string") return undefined;
  const trimmed = neutraliseMentions(value.trim());
  return trimmed === "" ? undefined : clip(trimmed, max);
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
