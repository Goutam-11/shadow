import type { ShadowConfig } from "../config.ts";
import type { DiffFile } from "../git.ts";
import type { Finding } from "../report.ts";
import type { ExecResult, ToolName, ToolOutcome, ToolOutcomeName, ToolPaths } from "./types.ts";

/**
 * Everything a per-tool `runX(ctx)` runner needs. The runner owns the shared
 * state (findings, outcomes, notes) and exposes it through these callbacks so
 * that per-tool modules stay free of ordering and accumulation logic.
 */
export interface ToolContext {
  readonly cwd: string;
  readonly config: ShadowConfig;
  readonly files: readonly DiffFile[];
  readonly paths: ToolPaths;
  readonly timeoutMs: number;
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly hasPackage: boolean;
  readonly hasPyproject: boolean;
  readonly tsFiles: readonly DiffFile[];
  readonly pythonFiles: readonly DiffFile[];
  /** True when `path:line` lies inside a reviewed changed range. */
  inDiff(path: string, line: number): boolean;
  runCommand(command: string, args: readonly string[], timeout?: number): ExecResult;
  pinnedFailure(name: ToolName, command: string): string | undefined;
  accept(finding: Finding): boolean;
  record(outcome: ToolOutcome): void;
  skip(name: ToolOutcomeName, detail: string): void;
  fail(name: ToolOutcomeName, detail: string): void;
}
