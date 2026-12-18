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

/** Deterministic tool evidence is bounded: 20 findings per tool, 50 overall. */
export const MAX_TOOL_FINDINGS_PER_TOOL = 20;
export const MAX_TOOL_FINDINGS_TOTAL = 50;

/** Test execution is evidence, not a lint pass, but it is reported like a tool. */
export type ToolOutcomeName = ToolName | "tests";

export interface ToolOutcome {
  name: ToolOutcomeName;
  status: "ok" | "skipped" | "failed";
  detail: string;
  findings: number;
}

export type TestStatus = "passed" | "failed" | "crashed";

/**
 * One real test run on the reviewed tree. The command output is untrusted text
 * (the tests are repository code); the counts and exit status are facts.
 */
export interface TestEvidence {
  command: string;
  status: TestStatus;
  passed: number;
  failed: number;
  /** Present only when it could be measured. */
  durationMs?: number;
  /** One-line count summary, e.g. "3 passed, 1 failed". */
  summary: string;
  /** Bounded tail of the command output for the prompt. */
  output: string;
}

export interface ToolsResult {
  findings: Finding[];
  /**
   * Accepted findings before `review.rules` / `--suppress` filtering, kept so
   * secret redaction cannot be disabled by suppressing the gitleaks rule.
   */
  rawFindings: Finding[];
  outcomes: ToolOutcome[];
  notes: string[];
  /** The executed test command, when one ran; absent when skipped or disabled. */
  tests?: TestEvidence;
}

export interface RunToolsOptions {
  cwd: string;
  files: readonly DiffFile[];
  config: ShadowConfig;
  paths?: ToolPaths;
  /** Rule ids suppressed for this run (`--suppress`). */
  suppress?: readonly string[];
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
