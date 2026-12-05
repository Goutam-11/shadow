/**
 * Shared CLI plumbing: help detection, error formatting, the model-client
 * fallback, and the GitHub context every write command needs.
 */

import type { ShadowConfig } from "../config.ts";
import { currentBranch, readRemote } from "../git.ts";
import { createGitHubClient, type GitHubClient } from "../github.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "../model.ts";
import type { CliOptions, CliResult } from "./types.ts";

export function hasHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The configured client, or a stub that fails at call time when
 * `OPENCODE_API_KEY` is absent — so `--help` and argument errors stay offline.
 */
export function resolveModelClient(config: ShadowConfig, options: CliOptions): ModelClient {
  if (options.modelClient !== undefined) return options.modelClient;
  const apiKey = process.env.OPENCODE_API_KEY;
  if (apiKey === undefined || apiKey === "") {
    return {
      complete: async () => {
        throw new ModelError("OPENCODE_API_KEY is not set", 0);
      },
    };
  }
  return createOpenCodeClient({ apiKey, model: config.model });
}

interface GitHubContext {
  client: GitHubClient;
  remote: { owner: string; repo: string };
  branch: string;
}

/** Resolve client + origin remote + branch, or the usage error explaining what is missing. */
export function githubContext(options: CliOptions): GitHubContext | CliResult {
  const cwd = options.cwd ?? process.cwd();
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
  if (token === "" && options.githubClient === undefined) {
    return { code: 2, out: "this command needs GITHUB_TOKEN or GH_TOKEN" };
  }
  const remote = readRemote(cwd);
  if (remote === undefined) {
    return { code: 2, out: "this command needs a GitHub origin remote" };
  }
  const client =
    options.githubClient ?? createGitHubClient({ token, log: (line) => console.error(line) });
  return { client, remote, branch: currentBranch(cwd) };
}
