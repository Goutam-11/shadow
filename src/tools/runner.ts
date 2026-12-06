import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Finding } from "../report.ts";
import type { ToolContext } from "./context.ts";
import { execute, pinnedFailure } from "./shared.ts";
import type { ExecResult, RunToolsOptions, ToolName, ToolOutcome, ToolsResult } from "./types.ts";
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

  const runCommand = (command: string, args: readonly string[], timeout = timeoutMs): ExecResult =>
    execute(command, args, cwd, timeout, env);

  const pinned = (name: ToolName, command: string): string | undefined =>
    pinnedFailure(name, command, runCommand);

  /**
   * A tool finding only exists when it anchors inside the reviewed diff. The
   * outcome count must use accepted findings, not raw tool matches: otherwise
   * the prompt says "1 finding" for a match the report cannot show, and the
   * model invents an anchor for it.
   */
  const accept = (finding: Finding): boolean => {
    const file = files.find((candidate) => candidate.path === finding.path);
    if (file === undefined) return false;
    if (!file.ranges.some((range) => finding.line >= range.start && finding.line <= range.end)) {
      return false;
    }
    findings.push(finding);
    return true;
  };

  const record = (outcome: ToolOutcome): void => {
    outcomes.push(outcome);
    notes.push(`${outcome.name}: ${outcome.status} — ${outcome.detail}`);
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

  runTsc(ctx);
  runEslint(ctx);
  runBiome(ctx);
  runRuff(ctx);
  runMypy(ctx);
  runSemgrep(ctx);
  runGitleaks(ctx);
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
