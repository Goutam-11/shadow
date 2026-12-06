import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ToolSetting } from "../config.ts";
import { findingId, type Category, type Finding, type Severity } from "../report.ts";
import type { ExecResult, ToolName, ToolPaths } from "./types.ts";

/** Versions pinned for the runners that can be installed deterministically. */
export const TOOL_PINS: Readonly<Record<ToolName, string>> = {
  tsc: "5.9.3",
  eslint: "10.16.0",
  biome: "2.6.10",
  ruff: "0.17.6",
  mypy: "2.4.1",
  semgrep: "1.188.0",
  gitleaks: "8.30.1",
  osv: "2.7.1",
};

export type RunCommand = (command: string, args: readonly string[], timeout?: number) => ExecResult;

export function pinnedFailure(
  name: ToolName,
  command: string,
  runCommand: RunCommand,
): string | undefined {
  const result = runCommand(command, ["--version"], 10_000);
  if (isMissing(result)) return `not installed (pinned ${TOOL_PINS[name]})`;
  const output = `${result.stdout}\n${result.stderr}`;
  const found = /(\d+\.\d+\.\d+)/.exec(output)?.[1];
  if (found === undefined) return `version unavailable (pinned ${TOOL_PINS[name]})`;
  if (found !== TOOL_PINS[name]) {
    return `version mismatch (pinned ${TOOL_PINS[name]}; found ${found})`;
  }
  return undefined;
}

export function makeFinding(
  rule: string,
  severity: Severity,
  category: Category,
  path: string,
  line: number,
  title: string,
  body: string,
  evidence: string,
): Finding {
  return {
    id: findingId(path, rule, title),
    rule,
    severity,
    category,
    path,
    line,
    side: "RIGHT",
    title,
    body,
    evidence,
    confidence: "high",
  };
}

export function resolve(name: ToolName, cwd: string, paths: ToolPaths): string | undefined {
  const explicit = paths[name];
  if (explicit !== undefined) return explicit;
  const fromEnv = process.env[`SHADOW_${name.toUpperCase()}`];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  if (name === "tsc") {
    const local = join(cwd, "node_modules", ".bin", "tsc");
    if (existsSync(local)) return local;
  }
  // The OSV binary is `osv-scanner`; the tool name stays short in config and reports.
  const binary = name === "osv" ? "osv-scanner" : name;
  return Bun.which(binary) ?? undefined;
}

export function execute(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  shell = false,
): ExecResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: env ?? process.env,
    // Only `tools.testCommand` opts in: it is maintainer policy in .review.yml.
    shell,
  });
  const error = result.error as (Error & { code?: string }) | undefined;
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error,
    timedOut:
      error?.code === "ETIMEDOUT" ||
      (result.signal !== null && result.signal !== undefined && result.status === null),
  };
}

export function isMissing(result: ExecResult): boolean {
  return result.error?.code === "ENOENT";
}

export function isEnabled(setting: ToolSetting, applies: boolean): boolean {
  return setting === "on" || (setting === "auto" && applies);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function parseJsonLoose(text: string): unknown {
  const first = text.indexOf("[");
  const last = text.lastIndexOf("]");
  return first >= 0 && last > first ? parseJson(text.slice(first, last + 1)) : parseJson(text);
}

export function repoPath(cwd: string, candidate: string): string | undefined {
  if (candidate === "" || candidate.startsWith("<")) return undefined;
  const absolute = isAbsolute(candidate) ? candidate : join(cwd, candidate);
  const path = relative(cwd, absolute).split(sep).join("/");
  return path.startsWith("../") || path === ".." ? undefined : path;
}

export function lineAtOffset(content: string, offset: number): number {
  if (offset <= 0) return content === "" ? 0 : 1;
  return content.slice(0, offset).split("\n").length;
}

export function cleanTitle(value: string): string {
  const trimmed = value.trim().replace(/\.$/, "");
  return trimmed.length > 90 ? `${trimmed.slice(0, 89)}…` : trimmed;
}

export function firstLine(value: string): string {
  const line = value.trim().split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line || "no output";
}

export function ruffSeverity(code: string): Severity {
  if (code === "F401" || code === "F811" || code === "F841" || /^[EW]\d/.test(code)) return "nit";
  if (code === "F821" || code === "F822" || code === "F823") return "major";
  if (code.startsWith("S")) return "major";
  return "minor";
}

export function ruffCategory(code: string): Category {
  if (code === "F401") return "style";
  if (code.startsWith("S")) return "security";
  if (code.startsWith("F8")) return "bug";
  return "maintainability";
}

export function hasEslintConfig(cwd: string): boolean {
  const files = [
    ".eslintrc",
    ".eslintrc.js",
    ".eslintrc.cjs",
    ".eslintrc.json",
    ".eslintrc.yaml",
    ".eslintrc.yml",
    "eslint.config.js",
    "eslint.config.mjs",
    "eslint.config.cjs",
    "eslint.config.ts",
    "eslint.config.mts",
    "eslint.config.cts",
  ];
  if (files.some((file) => existsSync(join(cwd, file)))) return true;
  const packagePath = join(cwd, "package.json");
  if (!existsSync(packagePath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as unknown;
    return isRecord(parsed) && isRecord(parsed.eslintConfig);
  } catch {
    return false;
  }
}

export function hasBiomeConfig(cwd: string): boolean {
  return ["biome.json", "biome.jsonc"].some((file) => existsSync(join(cwd, file)));
}
