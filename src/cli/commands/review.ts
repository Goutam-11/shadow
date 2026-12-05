/**
 * `shadow review` — review the local diff, optionally posting it to the
 * branch's pull request. The pipeline lives in `src/review/`; this module owns
 * flags, config loading and the post step only.
 */

import { postLocalReview } from "../../action.ts";
import { ConfigError, loadConfig, type ShadowConfig } from "../../config.ts";
import { GitError, currentBranch, readRemote } from "../../git.ts";
import { createGitHubClient } from "../../github.ts";
import { reviewLocal } from "../../review.ts";
import { parseReviewArgs } from "../args.ts";
import { REVIEW_HELP } from "../help.ts";
import { hasHelp, resolveModelClient } from "../helpers.ts";
import type { CliOptions, CliResult } from "../types.ts";

export async function runReview(args: readonly string[], options: CliOptions): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: REVIEW_HELP };

  const parsed = parseReviewArgs(args);
  if (!parsed.ok) return parsed.result;
  const { format, staged, baseRef, post, suppress } = parsed.args;

  let config: ShadowConfig;
  try {
    config = loadConfig(options).config;
  } catch (error) {
    if (error instanceof ConfigError) {
      return { code: 2, out: `invalid config: ${error.message}` };
    }
    throw error;
  }

  const modelClient = resolveModelClient(config, options);

  try {
    const cwd = options.cwd ?? process.cwd();
    const result = await reviewLocal({
      cwd,
      config,
      modelClient,
      baseRef,
      staged,
      format,
      suppress,
      ...(options.toolPaths === undefined ? {} : { toolPaths: options.toolPaths }),
    });

    if (!post) return { code: result.code, out: result.out };

    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? "";
    if (token === "" && options.githubClient === undefined) {
      return { code: 2, out: "review --post needs GITHUB_TOKEN or GH_TOKEN" };
    }
    const remote = readRemote(cwd);
    if (remote === undefined) {
      return { code: 2, out: "review --post needs a GitHub origin remote" };
    }
    const branch = currentBranch(cwd);
    const client =
      options.githubClient ??
      createGitHubClient({ token, log: (line) => console.error(line) });
    const posted = await postLocalReview({
      client,
      cwd,
      config,
      report: result.report,
      remote,
      branch,
      changedPaths: result.diagnostics.changedPaths,
      diagnostics: result.diagnostics,
      log: (line) => console.error(line),
    });
    if (posted.code !== 0) return { code: posted.code, out: `${result.out}\n${posted.out}` };
    return { code: 0, out: result.out };
  } catch (error) {
    if (error instanceof GitError) return { code: 2, out: `review failed: ${error.message}` };
    return {
      code: 2,
      out: `review failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
