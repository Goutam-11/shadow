/**
 * `shadow pr <n> review|describe|ask` — act on a pull request from a checkout
 * that must already be its head. Writes only with `--post`.
 */

import { postLocalReview } from "../../action.ts";
import { ConfigError, loadConfig, type ShadowConfig } from "../../config.ts";
import { askLocal, describeLocal } from "../../describe.ts";
import { readHead } from "../../git.ts";
import { brandLine, DESCRIBE_MARKER } from "../../report.ts";
import { reviewLocal } from "../../review.ts";
import { parsePrArgs } from "../args.ts";
import { PR_HELP } from "../help.ts";
import { errorMessage, githubContext, hasHelp, resolveModelClient } from "../helpers.ts";
import type { CliOptions, CliResult } from "../types.ts";

export async function runPr(args: readonly string[], options: CliOptions): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: PR_HELP };

  const parsed = parsePrArgs(args);
  if (!parsed.ok) return parsed.result;
  const { number, command, format, post, question } = parsed.args;

  const ctx = githubContext(options);
  if ("code" in ctx) return ctx;
  const cwd = options.cwd ?? process.cwd();

  try {
    const pr = await ctx.client.getPullRequest(ctx.remote.owner, ctx.remote.repo, number);
    if (readHead(cwd) !== pr.headSha) {
      return {
        code: 2,
        out: `checkout HEAD is not the PR head ${pr.headSha.slice(0, 7)}; check out the PR head first`,
      };
    }

    let config: ShadowConfig;
    try {
      config = loadConfig(options).config;
    } catch (error) {
      if (error instanceof ConfigError) return { code: 2, out: `invalid config: ${error.message}` };
      throw error;
    }
    const modelClient = resolveModelClient(config, options);
    const baseRef = `origin/${pr.baseRef}`;

    if (command === "describe") {
      const result = await describeLocal({ cwd, config, modelClient, baseRef, format });
      if (!post) return { code: 0, out: result.out };
      if (result.changedPaths.length === 0) {
        return { code: 2, out: "nothing to describe; the PR body was not changed" };
      }
      if (!pr.body.includes(DESCRIBE_MARKER)) {
        return { code: 2, out: "refusing to overwrite a PR body without <!-- shadow:describe -->" };
      }
      await ctx.client.updatePullRequestBody(ctx.remote.owner, ctx.remote.repo, pr.number, result.output.body);
      return { code: 0, out: result.out };
    }

    if (command === "ask") {
      const result = await askLocal({ cwd, config, modelClient, question, baseRef });
      if (post) {
        await ctx.client.createIssueComment(
          ctx.remote.owner,
          ctx.remote.repo,
          pr.number,
          `${brandLine()}\n\n${result.answer}`,
        );
      }
      return { code: 0, out: result.answer };
    }

    const result = await reviewLocal({
      cwd,
      config,
      modelClient,
      baseRef,
      format,
      target: { mode: "pr", owner: ctx.remote.owner, repo: ctx.remote.repo, number },
    });
    if (!post) return { code: result.code, out: result.out };
    const posted = await postLocalReview({
      client: ctx.client,
      cwd,
      config,
      report: result.report,
      remote: ctx.remote,
      pr,
      changedPaths: result.diagnostics.changedPaths,
      diagnostics: result.diagnostics,
      log: (line) => console.error(line),
    });
    if (posted.code !== 0) return { code: posted.code, out: `${result.out}\n${posted.out}` };
    return { code: 0, out: result.out };
  } catch (error) {
    return { code: 2, out: `pr ${command} failed: ${errorMessage(error)}` };
  }
}
