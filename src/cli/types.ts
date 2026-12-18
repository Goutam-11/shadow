/**
 * The public CLI types. `run` returns a `CliResult` instead of printing, so the
 * entrypoint and every test decide how output is surfaced.
 */

import type { GitHubClient } from "../github.ts";
import type { ModelClient } from "../model.ts";
import type { ToolPaths } from "../tools.ts";

export interface CliResult {
  code: number;
  out: string;
}

export interface CliOptions {
  cwd?: string;
  home?: string;
  /** Injected PATH for commands that check whether `shadow` is installed. */
  pathEnv?: string;
  toolPaths?: ToolPaths;
  modelClient?: ModelClient;
  /** Injected by tests; production builds a client from GITHUB_TOKEN/GH_TOKEN. */
  githubClient?: GitHubClient;
}
