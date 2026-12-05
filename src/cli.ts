#!/usr/bin/env bun
/**
 * shadow — personal pull-request reviewer.
 *
 * Phase 0: argument routing, per-command help, and the config loader.
 * Phase 1: `shadow review` runs the local diff + deterministic tools pipeline.
 */

import { postLocalReview } from "./action.ts";
import { ConfigError, formatConfigCheck, loadConfig } from "./config.ts";
import { GitError, currentBranch, readRemote } from "./git.ts";
import { createGitHubClient, type GitHubClient } from "./github.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "./model.ts";
import { reviewLocal } from "./review.ts";
import type { ReportFormat } from "./report.ts";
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
  --post      Write the body to the branch's GitHub PR  [D22]
  -h, --help  Print this help

docs/PLAN.md §9 phase 4 implements this command.`;

const PR_HELP = `shadow pr — review or respond to a pull request

Usage: shadow pr <number> [options]

Options:
  --format <md|json>        Output format (default: md); sarif lands in phase 5 [D19]
  --post                    Write to GitHub (writes require this)               [D22]
  -h, --help                Print this help

docs/PLAN.md §9 phase 3 implements this command.`;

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

docs/PLAN.md §9 phase 4 implements this command.`;

const CONFIG_HELP = `shadow config — inspect configuration

Usage: shadow config check

Subcommands:
  check   Print the resolved config and the source of each value

Options:
  -h, --help  Print this help`;

const PLANNED_HELP: Readonly<Record<string, string>> = {
  describe: DESCRIBE_HELP,
  pr: PR_HELP,
  fix: FIX_HELP,
  skills: SKILLS_HELP,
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

  let modelClient = options.modelClient;
  if (modelClient === undefined) {
    const apiKey = process.env.OPENCODE_API_KEY;
    modelClient =
      apiKey === undefined || apiKey === ""
        ? {
            complete: async () => {
              throw new ModelError("OPENCODE_API_KEY is not set", 0);
            },
          }
        : createOpenCodeClient({ apiKey, model: config.model });
  }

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
