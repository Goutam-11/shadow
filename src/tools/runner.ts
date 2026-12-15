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
  type ToolOutcomeName,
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

/**
 * External deterministic tools. This module may spawn tools, never git and
 * never the model. Every failure is downgraded to a note; a crashed tool must
 * never fail the review (D12, D27).
 */
export function runTools(options: RunToolsOptions): ToolsResult {
  const { cwd, files, config, paths = {}, timeoutMs = 90_000, env } = options;
  const findings: Finding[] = [];
  const outcomes: ToolOutcome[] = [];
  const notes: string[] = [];
  const acceptedByTool = new Map<ToolName, number>();
  const overflowByTool = new Map<ToolOutcomeName, number>();
  const duplicatesByTool = new Map<ToolOutcomeName, number>();
  const seenKeys = new Set<string>();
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
   * overall (issue #47); the same rule/path/line from any tool is one finding.
   */
  const accept = (finding: Finding): boolean => {
    const file = files.find((candidate) => candidate.path === finding.path);
    if (file === undefined) return false;
    if (!file.ranges.some((range) => finding.line >= range.start && finding.line <= range.end)) {
      return false;
    }
    const key = `${finding.rule}\u0000${finding.path}\u0000${finding.line}\u0000${finding.side}`;
    if (seenKeys.has(key)) {
      duplicatesByTool.set(activeTool, (duplicatesByTool.get(activeTool) ?? 0) + 1);
      return false;
    }
    const accepted = acceptedByTool.get(activeTool) ?? 0;
    if (accepted >= MAX_TOOL_FINDINGS_PER_TOOL || findings.length >= MAX_TOOL_FINDINGS_TOTAL) {
      overflowByTool.set(activeTool, (overflowByTool.get(activeTool) ?? 0) + 1);
      return false;
    }
    seenKeys.add(key);
    acceptedByTool.set(activeTool, accepted + 1);
    findings.push(finding);
    return true;
  };

  const record = (outcome: ToolOutcome): void => {
    const over = overflowByTool.get(outcome.name) ?? 0;
    const duplicates = duplicatesByTool.get(outcome.name) ?? 0;
    const detail = [
      outcome.detail,
      ...(over > 0 ? [`${over} over cap`] : []),
      ...(duplicates > 0
        ? [`${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped`]
        : []),
    ].join("; ");
    outcomes.push({ ...outcome, detail });
    notes.push(`${outcome.name}: ${outcome.status} — ${detail}`);
    overflowByTool.delete(outcome.name);
    duplicatesByTool.delete(outcome.name);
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
    runCommand,
    pinnedFailure: pinned,
    accept,
    record,
    skip,
    fail,
  };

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
    findings,
    outcomes,
    notes,
    ...(tests === undefined ? {} : { tests }),
  };
}
