#!/usr/bin/env bun
/**
 * shadow — personal pull-request reviewer.
 *
 * Phase 0: argument routing, per-command help, and the config loader.
 * Phase 1: `shadow review` runs the local diff + deterministic tools pipeline.
 */

import { postLocalReview } from "./action.ts";
import { ConfigError, formatConfigCheck, loadConfig, type ShadowConfig } from "./config.ts";
import { DescribeOutputError, askLocal, describeLocal } from "./describe.ts";
import { GitError, currentBranch, readHead, readRemote } from "./git.ts";
import { createGitHubClient, type GitHubClient } from "./github.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "./model.ts";
import { reviewLocal } from "./review.ts";
import { DESCRIBE_MARKER, brandLine, type ReportFormat } from "./report.ts";
import { installSkills, type SkillTarget } from "./skills.ts";
import type { ToolPaths } from "./tools.ts";
import { VERSION } from "./version.ts";

export { VERSION };

const USAGE = `shadow ${VERSION} — personal pull-request reviewer

Usage: shadow <command> [options]

Commands:
  review      Review local changes against origin/main
  describe    Write a PR body in the repo's template
  pr <n>      Review or respond to a pull request
  fix         Apply high-confidence suggestions from a report
  skills      Install the agent skills into ~/.agents/skills
  config      Inspect the resolved configuration (config check)

Options:
  --version   Print the version
  --help      Print this help

Run \`shadow <command> --help\` for that command's flags.

Exit codes:
  0  success
  2  bad usage or invalid config
  4  request-budget guard stopped the run`;

const REVIEW_HELP = `shadow review — review local changes against origin/main

Usage: shadow review [options]

Options:
  --format <md|json>        Output format (default: md); sarif lands in phase 5   [D19]
  --staged                  Review the staged diff instead of the working tree     [D18]
  --branch <ref>            Base ref (default: origin/main)                       [D18]
  --post                    Write the review to the branch's GitHub PR            [D22]
  --suppress <rule>         Drop a rule for this run (repeatable)                 [D21]
  -h, --help                Print this help

Phase 1 runs git, deterministic tools and the report serialisers. No model.`;

const DESCRIBE_HELP = `shadow describe — write a PR body in the repo's template

Usage: shadow describe [options]

Options:
  --format <md|json>  Output format (default: md)
  --staged            Describe the staged diff instead of the working tree
  --branch <ref>      Base ref (default: origin/main)
  --post              Patch the branch's PR body (only if it has <!-- shadow:describe -->)
  -h, --help          Print this help

The validation table is always emitted with placeholder rows.`;

const PR_HELP = `shadow pr — review, describe or ask about a pull request

Usage: shadow pr <number> [review|describe|ask] [options]

Options:
  --format <md|json>        Output format (default: md); sarif lands in phase 5 [D19]
  --post                    Write to GitHub (writes require this)               [D22]
  -h, --help                Print this help

The checkout must be the PR head. \`describe --post\` patches the body only when
it contains <!-- shadow:describe -->.`;

const FIX_HELP = `shadow fix — apply high-confidence suggestions from a JSON report

Usage: shadow fix --from <report.json> [--dry-run]

Options:
  --from <path>  JSON report produced by \`shadow review --format json\`
  --dry-run      Print the unified diff without touching files
  -h, --help     Print this help

docs/PLAN.md §9 phase 5 implements this command.`;

const SKILLS_HELP = `shadow skills — install the agent skills

Usage: shadow skills install [--target <dsh|opencode>]

Options:
  --target <dsh|opencode>  Install target (default: dsh)  [M6]
  -h, --help               Print this help

Writes three SKILL.md directories; the skill runs the CLI and interprets JSON.`;

const CONFIG_HELP = `shadow config — inspect configuration

Usage: shadow config check

Subcommands:
  check   Print the resolved config and the source of each value

Options:
  -h, --help  Print this help`;

const PLANNED_HELP: Readonly<Record<string, string>> = {
  fix: FIX_HELP,
};

export interface CliResult {
  code: number;
  out: string;
}

export interface CliOptions {
  cwd?: string;
  home?: string;
  toolPaths?: ToolPaths;
  modelClient?: ModelClient;
  /** Injected by tests; production builds a client from GITHUB_TOKEN/GH_TOKEN. */
  githubClient?: GitHubClient;
}

export async function run(argv: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  const first = argv[0] ?? "";

  if (first === "") return { code: 2, out: USAGE };
  if (first === "--version" || first === "-v") return { code: 0, out: VERSION };
  if (first === "--help" || first === "-h") return { code: 0, out: USAGE };

  const rest = argv.slice(1);

  if (first === "config") return runConfig(rest, options);
  if (first === "review") return await runReview(rest, options);
  if (first === "describe") return await runDescribe(rest, options);
  if (first === "pr") return await runPr(rest, options);
  if (first === "skills") return runSkills(rest, options);

  const plannedHelp = PLANNED_HELP[first];
  if (plannedHelp !== undefined) {
    if (hasHelp(rest)) return { code: 0, out: plannedHelp };
    return { code: 2, out: `${first}: not implemented yet — see docs/PLAN.md §9` };
  }

  return { code: 2, out: `unknown command: ${first}\n\n${USAGE}` };
}

function runConfig(args: readonly string[], options: CliOptions): CliResult {
  const first = args[0];

  if (first === undefined) return { code: 2, out: CONFIG_HELP };
  if (first === "--help" || first === "-h") return { code: 0, out: CONFIG_HELP };
  if (first !== "check") {
    return { code: 2, out: `unknown config command: ${first}\n\n${CONFIG_HELP}` };
  }

  const rest = args.slice(1);
  if (hasHelp(rest)) return { code: 0, out: CONFIG_HELP };
  if (rest.length > 0) {
    return { code: 2, out: `config check takes no arguments\n\n${CONFIG_HELP}` };
  }

  try {
    return { code: 0, out: formatConfigCheck(loadConfig(options)) };
  } catch (error) {
    if (error instanceof ConfigError) {
      return { code: 2, out: `invalid config: ${error.message}` };
    }
    throw error;
  }
}

async function runReview(args: readonly string[], options: CliOptions): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: REVIEW_HELP };

  let format: ReportFormat = "md";
  let staged = false;
  let baseRef = "origin/main";
  let post = false;
  const suppress: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--staged") {
      staged = true;
      continue;
    }
    if (arg === "--post") {
      post = true;
      continue;
    }
    if (arg === "--format" || arg === "--branch" || arg === "--suppress") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { code: 2, out: `missing value for ${arg}\n\n${REVIEW_HELP}` };
      }
      index += 1;
      if (arg === "--format") {
        if (value !== "md" && value !== "json") {
          if (value === "sarif") {
            return {
              code: 2,
              out: "review --format sarif is not implemented until phase 5; use md or json",
            };
          }
          return { code: 2, out: `unknown format: ${value}\n\n${REVIEW_HELP}` };
        }
        format = value;
      } else if (arg === "--branch") {
        baseRef = value;
      } else {
        suppress.push(value);
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { code: 2, out: `unknown option for review: ${arg}\n\n${REVIEW_HELP}` };
    }
    return { code: 2, out: `review takes no positional arguments: ${arg}\n\n${REVIEW_HELP}` };
  }

  let config;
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

function resolveModelClient(config: ShadowConfig, options: CliOptions): ModelClient {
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

function githubContext(options: CliOptions): GitHubContext | CliResult {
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

async function runDescribe(args: readonly string[], options: CliOptions): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: DESCRIBE_HELP };

  let format: "md" | "json" = "md";
  let post = false;
  let staged = false;
  let baseRef = "origin/main";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--post") {
      post = true;
      continue;
    }
    if (arg === "--staged") {
      staged = true;
      continue;
    }
    if (arg === "--format" || arg === "--branch") {
      const value = args[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { code: 2, out: `missing value for ${arg}\n\n${DESCRIBE_HELP}` };
      }
      index += 1;
      if (arg === "--format") {
        if (value !== "md" && value !== "json") {
          return { code: 2, out: `unknown format: ${value}\n\n${DESCRIBE_HELP}` };
        }
        format = value;
      } else {
        baseRef = value;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return { code: 2, out: `unknown option for describe: ${arg}\n\n${DESCRIBE_HELP}` };
    }
    return { code: 2, out: `describe takes no positional arguments: ${arg}\n\n${DESCRIBE_HELP}` };
  }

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

function runSkills(args: readonly string[], options: CliOptions): CliResult {
  if (args.length === 0 || hasHelp(args)) return { code: 0, out: SKILLS_HELP };
  if (args[0] !== "install") {
    return { code: 2, out: `unknown skills command: ${args[0]}\n\n${SKILLS_HELP}` };
  }

  let target: SkillTarget = "dsh";
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--target") {
      const value = args[index + 1];
      if (value === undefined) {
        return { code: 2, out: `missing value for --target\n\n${SKILLS_HELP}` };
      }
      if (value !== "dsh" && value !== "opencode") {
        return { code: 2, out: `--target must be dsh or opencode\n\n${SKILLS_HELP}` };
      }
      target = value;
      index += 1;
      continue;
    }
    return { code: 2, out: `unknown option for skills install: ${arg}\n\n${SKILLS_HELP}` };
  }

  const installed = installSkills({
    target,
    cwd: options.cwd ?? process.cwd(),
    ...(options.home === undefined ? {} : { home: options.home }),
  });
  return {
    code: 0,
    out: installed.map((skill) => `installed ${skill.name} -> ${skill.path}`).join("\n"),
  };
}

async function runPr(args: readonly string[], options: CliOptions): Promise<CliResult> {
  if (hasHelp(args)) return { code: 0, out: PR_HELP };
  const number = Number(args[0]);
  if (!Number.isInteger(number) || number < 1) {
    return { code: 2, out: `pr needs a pull request number\n\n${PR_HELP}` };
  }

  const command = args[1] ?? "review";
  if (command !== "review" && command !== "describe" && command !== "ask") {
    return { code: 2, out: `unknown pr command: ${command}\n\n${PR_HELP}` };
  }

  let format: "md" | "json" = "md";
  let post = false;
  let question = "";
  if (command === "ask") {
    const rest = args.slice(2);
    post = rest.includes("--post");
    const unknown = rest.find((arg) => arg.startsWith("-") && arg !== "--post");
    if (unknown !== undefined) {
      return { code: 2, out: `unknown option for pr ask: ${unknown}\n\n${PR_HELP}` };
    }
    question = rest.filter((arg) => arg !== "--post").join(" ").trim();
    if (question === "") {
      return { code: 2, out: `pr ask needs a question\n\n${PR_HELP}` };
    }
  } else {
    for (let index = 2; index < args.length; index += 1) {
      const arg = args[index] ?? "";
      if (arg === "--post") {
        post = true;
        continue;
      }
      if (arg === "--format") {
        const value = args[index + 1];
        if (value !== "md" && value !== "json") {
          return { code: 2, out: `--format must be md or json\n\n${PR_HELP}` };
        }
        format = value;
        index += 1;
        continue;
      }
      return { code: 2, out: `unknown option for pr: ${arg}\n\n${PR_HELP}` };
    }
  }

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
      log: (line) => console.error(line),
    });
    if (posted.code !== 0) return { code: posted.code, out: `${result.out}\n${posted.out}` };
    return { code: 0, out: result.out };
  } catch (error) {
    return { code: 2, out: `pr ${command} failed: ${errorMessage(error)}` };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasHelp(args: readonly string[]): boolean {
  return args.includes("--help") || args.includes("-h");
}

if (import.meta.main) {
  const result = await run(process.argv.slice(2));
  if (result.out) {
    if (result.code === 0) console.log(result.out);
    else console.error(result.out);
  }
  process.exit(result.code);
}
