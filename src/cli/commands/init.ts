/**
 * `shadow init` — write the minimal `.review.yml` and the reusable-workflow
 * caller from checked-in templates. Local file I/O only: this command never
 * calls GitHub and never needs a token.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseInitArgs } from "../args.ts";
import { INIT_HELP } from "../help.ts";
import { errorMessage, hasHelp } from "../helpers.ts";
import { INIT_REVIEW_TEMPLATE, INIT_WORKFLOW_TEMPLATE } from "../templates.ts";
import type { CliOptions, CliResult } from "../types.ts";

interface PlannedFile {
  path: string;
  content: string;
}

function nextSteps(files: readonly PlannedFile[]): string[] {
  return [
    "Next steps:",
    "  1. Set the model key (required):",
    "     gh secret set OPENCODE_API_KEY --repo <owner>/<repo>",
    "  2. Optional: post as shadow-sama-bot[bot] with GitHub App secrets:",
    "     gh secret set SHADOW_APP_ID --repo <owner>/<repo>",
    "     gh secret set SHADOW_APP_PRIVATE_KEY --repo <owner>/<repo>",
    "     See docs/GITHUB_APP.md.",
    "  3. Optional: create the skip label:",
    '     gh label create shadow:skip --repo <owner>/<repo> --description "Skip shadow review" --color "d4c5f9"',
    `  4. Commit ${files.map((file) => file.path).join(" and ")}.`,
    "  Config reference: https://github.com/Goutam-11/shadow/blob/main/docs/.review.example.yml",
  ];
}

export function runInit(args: readonly string[], options: CliOptions): CliResult {
  if (hasHelp(args)) return { code: 0, out: INIT_HELP };

  const parsed = parseInitArgs(args);
  if (!parsed.ok) return parsed.result;
  const parsedArgs = parsed.args;
  const cwd = options.cwd ?? process.cwd();
  const files: PlannedFile[] = [];
  if (!parsedArgs.workflowOnly) {
    files.push({ path: ".review.yml", content: INIT_REVIEW_TEMPLATE });
  }
  if (!parsedArgs.configOnly) {
    files.push({
      path: ".github/workflows/shadow.yml",
      content: INIT_WORKFLOW_TEMPLATE,
    });
  }

  const existing = files
    .map((file) => file.path)
    .filter((path) => existsSync(join(cwd, path)));
  const nonFiles = existing.filter((path) => {
    try {
      return !statSync(join(cwd, path)).isFile();
    } catch {
      return false;
    }
  });
  if (!parsedArgs.dryRun && existing.length > 0 && !parsedArgs.force) {
    return {
      code: 2,
      out: [
        "refusing to overwrite existing file(s) without --force:",
        ...existing.map((path) => `  - ${path}`),
        "",
        "Use --force to replace them, or --dry-run to preview.",
      ].join("\n"),
    };
  }

  if (parsedArgs.dryRun) {
    const lines = ["dry run — no files written", ""];
    if (existing.length > 0 && !parsedArgs.force) {
      lines.push(
        `existing file(s) would be left untouched without --force: ${existing.join(", ")}`,
        "",
      );
    }
    for (const file of files) {
      lines.push(`--- ${file.path} ---`, file.content.replace(/\n$/, ""), "");
    }
    lines.push(...nextSteps(files));
    return { code: 0, out: lines.join("\n") };
  }

  if (nonFiles.length > 0) {
    return {
      code: 2,
      out: [
        "cannot overwrite target(s) that are not regular files:",
        ...nonFiles.map((path) => `  - ${path}`),
        "",
        "Remove the directory or other non-file target, then re-run.",
      ].join("\n"),
    };
  }

  const backups = new Map<string, Buffer | null>();
  try {
    for (const file of files) {
      const absolute = join(cwd, file.path);
      backups.set(
        file.path,
        existsSync(absolute) ? readFileSync(absolute) : null,
      );
    }
  } catch (error) {
    return {
      code: 2,
      out: `could not read existing init target(s): ${errorMessage(error)}\n\nNo files were changed.`,
    };
  }

  const written: PlannedFile[] = [];
  try {
    for (const file of files) {
      const absolute = join(cwd, file.path);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, file.content, "utf8");
      written.push(file);
    }
  } catch (error) {
    for (const file of written.reverse()) {
      const absolute = join(cwd, file.path);
      const backup = backups.get(file.path);
      try {
        if (backup === null || backup === undefined) rmSync(absolute, { force: true });
        else writeFileSync(absolute, backup);
      } catch {
        // Best-effort restore; the original error is still reported.
      }
    }
    return {
      code: 2,
      out: `could not write init files: ${errorMessage(error)}\n\nNo files were changed.`,
    };
  }

  return {
    code: 0,
    out: [...files.map((file) => `wrote ${file.path}`), "", ...nextSteps(files)].join("\n"),
  };
}
