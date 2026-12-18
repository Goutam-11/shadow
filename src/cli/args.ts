/**
 * Argument parsing for each command. Parsers are pure: they return either the
 * typed options or the `CliResult` (code 2 plus the right help page) the command
 * should return unchanged. `--help` is handled by the command modules before
 * parsing, so help wins over a bad flag exactly as it always has.
 */

import type { ReportFormat } from "../report.ts";
import type { SkillTarget } from "../skills.ts";
import {
  DESCRIBE_HELP,
  INIT_HELP,
  PR_HELP,
  REVIEW_HELP,
  SKILLS_HELP,
} from "./help.ts";
import type { CliResult } from "./types.ts";

/** A parse either yields typed options or the usage error to return verbatim. */
export type Parsed<T> = { ok: true; args: T } | { ok: false; result: CliResult };

export interface ReviewArgs {
  format: ReportFormat;
  staged: boolean;
  baseRef: string;
  post: boolean;
  suppress: string[];
}

export function parseReviewArgs(args: readonly string[]): Parsed<ReviewArgs> {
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
        return { ok: false, result: { code: 2, out: `missing value for ${arg}\n\n${REVIEW_HELP}` } };
      }
      index += 1;
      if (arg === "--format") {
        if (value !== "md" && value !== "json") {
          if (value === "sarif") {
            return {
              ok: false,
              result: {
                code: 2,
                out: "review --format sarif is not implemented until phase 5; use md or json",
              },
            };
          }
          return {
            ok: false,
            result: { code: 2, out: `unknown format: ${value}\n\n${REVIEW_HELP}` },
          };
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
      return {
        ok: false,
        result: { code: 2, out: `unknown option for review: ${arg}\n\n${REVIEW_HELP}` },
      };
    }
    return {
      ok: false,
      result: { code: 2, out: `review takes no positional arguments: ${arg}\n\n${REVIEW_HELP}` },
    };
  }

  return { ok: true, args: { format, staged, baseRef, post, suppress } };
}

export interface DescribeArgs {
  format: "md" | "json";
  post: boolean;
  staged: boolean;
  baseRef: string;
}

export function parseDescribeArgs(args: readonly string[]): Parsed<DescribeArgs> {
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
        return {
          ok: false,
          result: { code: 2, out: `missing value for ${arg}\n\n${DESCRIBE_HELP}` },
        };
      }
      index += 1;
      if (arg === "--format") {
        if (value !== "md" && value !== "json") {
          return {
            ok: false,
            result: { code: 2, out: `unknown format: ${value}\n\n${DESCRIBE_HELP}` },
          };
        }
        format = value;
      } else {
        baseRef = value;
      }
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        result: { code: 2, out: `unknown option for describe: ${arg}\n\n${DESCRIBE_HELP}` },
      };
    }
    return {
      ok: false,
      result: {
        code: 2,
        out: `describe takes no positional arguments: ${arg}\n\n${DESCRIBE_HELP}`,
      },
    };
  }
  return { ok: true, args: { format, post, staged, baseRef } };
}

export interface PrArgs {
  number: number;
  command: "review" | "describe" | "ask";
  format: "md" | "json";
  post: boolean;
  question: string;
}

export function parsePrArgs(args: readonly string[]): Parsed<PrArgs> {
  const number = Number(args[0]);
  if (!Number.isInteger(number) || number < 1) {
    return { ok: false, result: { code: 2, out: `pr needs a pull request number\n\n${PR_HELP}` } };
  }

  const command = args[1] ?? "review";
  if (command !== "review" && command !== "describe" && command !== "ask") {
    return { ok: false, result: { code: 2, out: `unknown pr command: ${command}\n\n${PR_HELP}` } };
  }

  let format: "md" | "json" = "md";
  let post = false;
  let question = "";
  if (command === "ask") {
    const rest = args.slice(2);
    post = rest.includes("--post");
    const unknown = rest.find((arg) => arg.startsWith("-") && arg !== "--post");
    if (unknown !== undefined) {
      return {
        ok: false,
        result: { code: 2, out: `unknown option for pr ask: ${unknown}\n\n${PR_HELP}` },
      };
    }
    question = rest.filter((arg) => arg !== "--post").join(" ").trim();
    if (question === "") {
      return { ok: false, result: { code: 2, out: `pr ask needs a question\n\n${PR_HELP}` } };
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
          return { ok: false, result: { code: 2, out: `--format must be md or json\n\n${PR_HELP}` } };
        }
        format = value;
        index += 1;
        continue;
      }
      return { ok: false, result: { code: 2, out: `unknown option for pr: ${arg}\n\n${PR_HELP}` } };
    }
  }

  return { ok: true, args: { number, command, format, post, question } };
}

/** Options after `skills install` — the subcommand itself is checked by the command. */
export function parseSkillsArgs(args: readonly string[]): Parsed<SkillTarget> {
  let target: SkillTarget = "dsh";
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--target") {
      const value = args[index + 1];
      if (value === undefined) {
        return {
          ok: false,
          result: { code: 2, out: `missing value for --target\n\n${SKILLS_HELP}` },
        };
      }
      if (value !== "dsh" && value !== "opencode") {
        return {
          ok: false,
          result: { code: 2, out: `--target must be dsh or opencode\n\n${SKILLS_HELP}` },
        };
      }
      target = value;
      index += 1;
      continue;
    }
    return {
      ok: false,
      result: { code: 2, out: `unknown option for skills install: ${arg}\n\n${SKILLS_HELP}` },
    };
  }
  return { ok: true, args: target };
}

export interface InitArgs {
  configOnly: boolean;
  workflowOnly: boolean;
  force: boolean;
  dryRun: boolean;
}

export function parseInitArgs(args: readonly string[]): Parsed<InitArgs> {
  let configOnly = false;
  let workflowOnly = false;
  let force = false;
  let dryRun = false;

  for (const arg of args) {
    if (arg === "--config-only") {
      configOnly = true;
      continue;
    }
    if (arg === "--workflow-only") {
      workflowOnly = true;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return {
        ok: false,
        result: { code: 2, out: `unknown option for init: ${arg}\n\n${INIT_HELP}` },
      };
    }
    return {
      ok: false,
      result: { code: 2, out: `init takes no positional arguments: ${arg}\n\n${INIT_HELP}` },
    };
  }

  if (configOnly && workflowOnly) {
    return {
      ok: false,
      result: {
        code: 2,
        out: `--config-only and --workflow-only cannot be used together\n\n${INIT_HELP}`,
      },
    };
  }

  return { ok: true, args: { configOnly, workflowOnly, force, dryRun } };
}
