import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../report.ts";
import type { ToolContext } from "./context.ts";
import { execute, pinnedFailure } from "./shared.ts";
import {
  MAX_TOOL_FINDINGS_PER_TOOL,
  MAX_TOOL_FINDINGS_TOTAL,
  type ExecResult,
  type RunToolsOptions,
  type ToolName,
  type ToolOutcome,
  type ToolsResult,
} from "./types.ts";
import { runTsc } from "./tsc.ts";
import { runEslint } from "./eslint.ts";
import { runBiome } from "./biome.ts";
import { runRuff } from "./ruff.ts";
import { runMypy } from "./mypy.ts";
import { runSemgrep } from "./semgrep.ts";
import { runGitleaks } from "./gitleaks.ts";
import { runOsv } from "./osv.ts";
import { runTests } from "./tests.ts";

const SEVERITY_RANK: Record<Finding["severity"], number> = {
  nit: 0,
  minor: 1,
  major: 2,
  blocker: 3,
};

/** The identity used to collapse the same rule at the same anchor. */
export function toolFindingKey(
  finding: Pick<Finding, "rule" | "path" | "line" | "side">,
): string {
  return `${finding.rule}\u0000${finding.path}\u0000${finding.line}\u0000${finding.side}`;
}

/** When two tools collapse onto one key, keep the more serious finding. */
export function preferToolFinding(candidate: Finding, existing: Finding): boolean {
  const severity = SEVERITY_RANK[candidate.severity] - SEVERITY_RANK[existing.severity];
  if (severity !== 0) return severity > 0;
  return candidate.category === "security" && existing.category !== "security";
}

/**
 * Bounded, deduplicated tool evidence for one review. Per-tool counts and
 * overflow/duplicate counters are keyed by the same tool argument, so a tool's
 * note cannot read another tool's overflow.
 */
export class ToolEvidenceCaps {
  readonly findings: Finding[] = [];
  private readonly acceptedByTool = new Map<ToolName, number>();
  private readonly overflowByTool = new Map<ToolName, number>();
  private readonly duplicatesByTool = new Map<ToolName, number>();
  private readonly byKey = new Map<string, number>();

  accept(tool: ToolName, finding: Finding): boolean {
    const key = toolFindingKey(finding);
    const index = this.byKey.get(key);
    if (index !== undefined) {
      const existing = this.findings[index];
      this.duplicatesByTool.set(tool, (this.duplicatesByTool.get(tool) ?? 0) + 1);
      if (existing !== undefined && preferToolFinding(finding, existing)) {
        this.findings[index] = finding;
      }
      return false;
    }
    const accepted = this.acceptedByTool.get(tool) ?? 0;
    if (accepted >= MAX_TOOL_FINDINGS_PER_TOOL || this.findings.length >= MAX_TOOL_FINDINGS_TOTAL) {
      this.overflowByTool.set(tool, (this.overflowByTool.get(tool) ?? 0) + 1);
      return false;
    }
    this.byKey.set(key, this.findings.length);
    this.findings.push(finding);
    this.acceptedByTool.set(tool, accepted + 1);
    return true;
  }

  /** Append this tool's overflow/duplicate counts to its outcome detail. */
  consume(tool: ToolName, detail: string): string {
    const over = this.overflowByTool.get(tool) ?? 0;
    const duplicates = this.duplicatesByTool.get(tool) ?? 0;
    this.overflowByTool.delete(tool);
    this.duplicatesByTool.delete(tool);
    if (over === 0 && duplicates === 0) return detail;
    return [
      detail,
      ...(over > 0 ? [`${over} over cap`] : []),
      ...(duplicates > 0
        ? [`${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`]
        : []),
    ].join("; ");
  }
}

/**
 * External deterministic tools. This module may spawn tools, never git and
 * never the model. Every failure is downgraded to a note; a crashed tool must
 * never fail the review (D12, D27).
 */
export function runTools(options: RunToolsOptions): ToolsResult {
  const { cwd, files, config, paths = {}, timeoutMs = 90_000, env } = options;
  const suppressed = new Set(options.suppress ?? []);
  const budget = new ToolEvidenceCaps();
  const rawFindings: Finding[] = [];
  const outcomes: ToolOutcome[] = [];
  const notes: string[] = [];
  let activeTool: ToolName = "tsc";

  const runCommand = (command: string, args: readonly string[], timeout = timeoutMs): ExecResult =>
    execute(command, args, cwd, timeout, env);

  const pinned = (name: ToolName, command: string): string | undefined =>
    pinnedFailure(name, command, runCommand);

  /**
   * A tool finding only exists when it anchors inside the reviewed diff. The
   * outcome count must use accepted findings, not raw tool matches: otherwise
   * the prompt says "1 finding" for a match the report cannot show, and the
   * model invents an anchor for it. Accepted evidence is bounded per tool and
   * overall (issue #47); the same rule/path/line/side from any tool is one
   * finding, preferring the higher-severity copy when they collapse.
   */
  const inDiff = (path: string, line: number): boolean => {
    const file = files.find((candidate) => candidate.path === path);
    if (file === undefined) return false;
    return file.ranges.some((range) => line >= range.start && line <= range.end);
  };

  const accept = (finding: Finding): boolean => {
    if (!inDiff(finding.path, finding.line)) return false;
    rawFindings.push(finding);
    if (config.review.rules[finding.rule] === "off" || suppressed.has(finding.rule)) {
      return false;
    }
    return budget.accept(activeTool, finding);
  };

  const record = (outcome: ToolOutcome): void => {
    const detail = budget.consume(activeTool, outcome.detail);
    outcomes.push({ ...outcome, detail });
    notes.push(`${outcome.name}: ${outcome.status} — ${detail}`);
  };

  const skip = (name: ToolName, detail: string): void => {
    record({ name, status: "skipped", detail, findings: 0 });
  };

  const fail = (name: ToolName, detail: string): void => {
    record({ name, status: "failed", detail, findings: 0 });
  };

  const hasPackage = existsSync(join(cwd, "package.json"));
  const hasPyproject = existsSync(join(cwd, "pyproject.toml"));
  const pythonFiles = files.filter((file) => file.path.endsWith(".py") && file.status !== "deleted");
  const tsFiles = files.filter(
    (file) =>
      file.status !== "deleted" &&
      /\.(?:[cm]?[jt]sx?)$/.test(file.path) &&
      !file.path.endsWith(".d.ts"),
  );

  const ctx: ToolContext = {
    cwd,
    config,
    files,
    paths,
    timeoutMs,
    env,
    hasPackage,
    hasPyproject,
    tsFiles,
    pythonFiles,
    inDiff,
    runCommand,
    pinnedFailure: pinned,
    accept,
    record,
    skip,
    fail,
  };

  // Fixed order: the total cap is consumed in this order (documented in
  // docs/SETUP.md); overflow is reported in the starving tool's note.
  activeTool = "tsc";
  runTsc(ctx);
  activeTool = "eslint";
  runEslint(ctx);
  activeTool = "biome";
  runBiome(ctx);
  activeTool = "ruff";
  runRuff(ctx);
  activeTool = "mypy";
  runMypy(ctx);
  activeTool = "semgrep";
  runSemgrep(ctx);
  activeTool = "gitleaks";
  runGitleaks(ctx);
  activeTool = "osv";
  runOsv(ctx);
  // Tests execute the reviewed tree, so they run last and never change findings.
  const tests = runTests(ctx);

  return {
    findings: budget.findings,
    rawFindings,
    outcomes,
    notes,
    ...(tests === undefined ? {} : { tests }),
  };
}
