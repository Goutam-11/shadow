/**
 * `shadow describe` — write a PR body from the current diff in the repo
 * template. Validation rows stay placeholders; the body is only patched when it
 * already carries the describe marker.
 */

import { ConfigError, loadConfig, type ShadowConfig } from "../../config.ts";
import { describeLocal } from "../../describe.ts";
import { readHead } from "../../git.ts";
import { DESCRIBE_MARKER } from "../../report.ts";
import { parseDescribeArgs } from "../args.ts";
import { DESCRIBE_HELP } from "../help.ts";
import { errorMessage, githubContext, hasHelp, resolveModelClient } from "../helpers.ts";
import type { CliOptions, CliResult } from "../types.ts";

export async function runDescribe(
  args: readonly string[],
  options: CliOptions,
): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: DESCRIBE_HELP };

  const parsed = parseDescribeArgs(args);
  if (!parsed.ok) return parsed.result;
  const { format, post, staged, baseRef } = parsed.args;

  const cwd = options.cwd ?? process.cwd();
  let config: ShadowConfig;
  try {
    config = loadConfig(options).config;
  } catch (error) {
    if (error instanceof ConfigError) return { code: 2, out: `invalid config: ${error.message}` };
    throw error;
  }

  try {
    const result = await describeLocal({
      cwd,
      config,
      modelClient: resolveModelClient(config, options),
      baseRef,
      staged,
      format,
    });
    if (!post) return { code: result.code, out: result.out };
    if (result.changedPaths.length === 0) {
      return { code: 2, out: "nothing to describe; the PR body was not changed" };
    }

    const ctx = githubContext(options);
    if ("code" in ctx) return ctx;
    const pr = await ctx.client.findPullRequestForHead(ctx.remote.owner, ctx.remote.repo, ctx.branch);
    if (pr === undefined) {
      return { code: 2, out: "no open pull request for this branch; nothing was posted" };
    }
    if (pr.headSha !== readHead(cwd)) {
      return {
        code: 2,
        out: `local HEAD is not the PR head ${pr.headSha.slice(0, 7)}; push before posting`,
      };
    }
    if (!pr.body.includes(DESCRIBE_MARKER)) {
      return {
        code: 2,
        out: "refusing to overwrite a PR body without <!-- shadow:describe -->",
      };
    }
    await ctx.client.updatePullRequestBody(ctx.remote.owner, ctx.remote.repo, pr.number, result.output.body);
    return { code: 0, out: result.out };
  } catch (error) {
    return { code: 2, out: `describe failed: ${errorMessage(error)}` };
  }
}
