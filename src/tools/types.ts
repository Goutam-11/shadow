import type { ShadowConfig } from "../config.ts";
import type { DiffFile } from "../git.ts";
import type { Finding } from "../report.ts";

/**
 * Shared types for the external deterministic tool runners. Implementation
 * modules live under `src/tools/`; `src/tools.ts` is the public facade.
 */

export const TOOL_NAMES = [
  "tsc",
  "eslint",
  "biome",
  "ruff",
  "mypy",
  "semgrep",
  "gitleaks",
  "osv",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolPaths = Partial<Record<ToolName, string>>;

export interface ToolOutcome {
  name: ToolName;
  status: "ok" | "skipped" | "failed";
  detail: string;
  findings: number;
}

export interface ToolsResult {
  findings: Finding[];
  outcomes: ToolOutcome[];
  notes: string[];
}

export interface RunToolsOptions {
  cwd: string;
  files: readonly DiffFile[];
  config: ShadowConfig;
  paths?: ToolPaths;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

/** Internal shape of a spawned tool process; never part of the public API. */
export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: (Error & { code?: string }) | undefined;
  timedOut: boolean;
}
