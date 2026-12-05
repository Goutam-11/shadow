import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ShadowConfig, ToolSetting } from "./config.ts";
import type { DiffFile } from "./git.ts";
import {
  findingId,
  type Category,
  type Finding,
  type Severity,
} from "./report.ts";

/**
 * External deterministic tools. This module may spawn tools, never git and
 * never the model. Every failure is downgraded to a note; a crashed tool must
 * never fail the review (D12, D27).
 */

export const TOOL_NAMES = ["tsc", "eslint", "biome", "ruff", "mypy", "semgrep", "gitleaks"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export type ToolPaths = Partial<Record<ToolName, string>>;

/** Versions pinned for the runners that can be installed deterministically. */
export const TOOL_PINS: Readonly<Record<ToolName, string>> = {
  tsc: "5.9.3",
  eslint: "10.16.0",
  biome: "2.6.10",
  ruff: "0.17.6",
  mypy: "2.4.1",
  semgrep: "1.188.0",
  gitleaks: "8.30.1",
};

export interface ToolOutcome {
  name: ToolName;
  status: "ok" | "skipped" | "failed";
  detail: string;
  findings: number;
}

export interface ToolsResult {
  findings: Finding[];
  outcomes: ToolOutcome[];
  notes: string[];
}

export interface RunToolsOptions {
  cwd: string;
  files: readonly DiffFile[];
  config: ShadowConfig;
  paths?: ToolPaths;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error: (Error & { code?: string }) | undefined;
  timedOut: boolean;
}

export function runTools(options: RunToolsOptions): ToolsResult {
  const { cwd, files, config, paths = {}, timeoutMs = 90_000, env } = options;
  const findings: Finding[] = [];
  const outcomes: ToolOutcome[] = [];
  const notes: string[] = [];

  const runCommand = (command: string, args: readonly string[], timeout = timeoutMs): ExecResult =>
    execute(command, args, cwd, timeout, env);

  const pinnedFailure = (name: ToolName, command: string): string | undefined => {
    const result = runCommand(command, ["--version"], 10_000);
    if (isMissing(result)) return `not installed (pinned ${TOOL_PINS[name]})`;
    const output = `${result.stdout}\n${result.stderr}`;
    const found = /(\d+\.\d+\.\d+)/.exec(output)?.[1];
    if (found === undefined) return `version unavailable (pinned ${TOOL_PINS[name]})`;
    if (found !== TOOL_PINS[name]) {
      return `version mismatch (pinned ${TOOL_PINS[name]}; found ${found})`;
    }
    return undefined;
  };

  /**
   * A tool finding only exists when it anchors inside the reviewed diff. The
   * outcome count must use accepted findings, not raw tool matches: otherwise
   * the prompt says "1 finding" for a match the report cannot show, and the
   * model invents an anchor for it.
   */
  const accept = (finding: Finding): boolean => {
    const file = files.find((candidate) => candidate.path === finding.path);
    if (file === undefined) return false;
    if (!file.ranges.some((range) => finding.line >= range.start && finding.line <= range.end)) {
      return false;
    }
    findings.push(finding);
    return true;
  };

  const record = (outcome: ToolOutcome): void => {
    outcomes.push(outcome);
    notes.push(`${outcome.name}: ${outcome.status} — ${outcome.detail}`);
  };

  const skip = (name: ToolName, detail: string): void => {
    record({ name, status: "skipped", detail, findings: 0 });
  };

  const fail = (name: ToolName, detail: string): void => {
    record({ name, status: "failed", detail, findings: 0 });
  };

  const hasPackage = existsSync(join(cwd, "package.json"));
  const hasPyproject = existsSync(join(cwd, "pyproject.toml"));
  const pythonFiles = files.filter((file) => file.path.endsWith(".py") && file.status !== "deleted");
  const tsFiles = files.filter(
    (file) =>
      file.status !== "deleted" &&
      /\.(?:[cm]?[jt]sx?)$/.test(file.path) &&
      !file.path.endsWith(".d.ts"),
  );

  runTsc();
  runEslint();
  runBiome();
  runRuff();
  runMypy();
  runSemgrep();
  runGitleaks();

  return { findings, outcomes, notes };

  function runTsc(): void {
    if (!hasPackage) {
      skip("tsc", "no package.json");
      return;
    }
    if (tsFiles.length === 0) {
      skip("tsc", "no TypeScript/JavaScript files changed");
      return;
    }
    const command = resolve("tsc", cwd, paths);
    if (command === undefined) {
      skip("tsc", `not installed (pinned ${TOOL_PINS.tsc})`);
      return;
    }
    const pin = pinnedFailure("tsc", command);
    if (pin !== undefined) {
      skip("tsc", pin);
      return;
    }

    const result = runCommand(command, ["--noEmit", "--pretty", "false"], timeoutMs);
    if (isMissing(result)) {
      skip("tsc", `not installed (pinned ${TOOL_PINS.tsc})`);
      return;
    }
    if (result.timedOut) {
      fail("tsc", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    if (result.status === 0) {
      record({ name: "tsc", status: "ok", detail: "clean", findings: 0 });
      return;
    }

    let count = 0;
    for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
      const match =
        /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/.exec(line) ??
        /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/.exec(line);
      if (match === null) continue;
      const path = repoPath(cwd, match[1] ?? "");
      if (path === undefined) continue;
      const lineNumber = Number(match[2]);
      const severity: Severity = match[4] === "error" ? "major" : "minor";
      const rule = `tsc/${match[5] ?? "TS0000"}`;
      const title = cleanTitle(match[6] ?? "TypeScript diagnostic");
      if (accept(makeFinding(rule, severity, "bug", path, lineNumber, title, title, `tsc ${match[5] ?? ""}`))) {
        count += 1;
      }
    }
    record({
      name: "tsc",
      status: count > 0 ? "ok" : "failed",
      detail: count > 0 ? `${count} diagnostic(s)` : firstLine(result.stderr || result.stdout),
      findings: count,
    });
  }

  function runEslint(): void {
    if (!hasPackage) {
      skip("eslint", "no package.json");
      return;
    }
    if (!hasEslintConfig(cwd)) {
      skip("eslint", "no eslint config");
      return;
    }
    if (!isEnabled(config.tools.eslint, true)) {
      skip("eslint", "disabled by tools.eslint");
      return;
    }
    const command = resolve("eslint", cwd, paths);
    if (command === undefined) {
      skip("eslint", `not installed (pinned ${TOOL_PINS.eslint})`);
      return;
    }
    const pin = pinnedFailure("eslint", command);
    if (pin !== undefined) {
      skip("eslint", pin);
      return;
    }
    const targets = files
      .filter((file) => file.status !== "deleted" && /\.(?:[cm]?[jt]sx?)$/.test(file.path))
      .map((file) => file.path);
    if (targets.length === 0) {
      skip("eslint", "no JavaScript/TypeScript files changed");
      return;
    }

    const result = runCommand(command, ["--format", "json", ...targets], timeoutMs);
    if (isMissing(result)) {
      skip("eslint", `not installed (pinned ${TOOL_PINS.eslint})`);
      return;
    }
    if (result.timedOut) {
      fail("eslint", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    const parsed = parseJson(result.stdout);
    if (!Array.isArray(parsed)) {
      fail("eslint", firstLine(result.stderr || result.stdout));
      return;
    }

    let count = 0;
    for (const entry of parsed) {
      if (!isRecord(entry) || typeof entry.filePath !== "string") continue;
      const path = repoPath(cwd, entry.filePath);
      if (path === undefined) continue;
      const messages = Array.isArray(entry.messages) ? entry.messages : [];
      for (const message of messages) {
        if (!isRecord(message) || typeof message.message !== "string") continue;
        const lineNumber = typeof message.line === "number" ? message.line : 0;
        if (lineNumber < 1) continue;
        const ruleId = typeof message.ruleId === "string" ? message.ruleId : "unknown";
        const severity: Severity = message.severity === 2 ? "major" : "minor";
        const title = cleanTitle(message.message);
        if (
          accept(
          makeFinding(
            `eslint/${ruleId}`,
            severity,
            "maintainability",
            path,
            lineNumber,
            title,
            message.message,
            `eslint ${ruleId}`,
          ),
        )
        ) {
          count += 1;
        }
      }
    }
    record({
      name: "eslint",
      status: "ok",
      detail: `${count} finding(s)`,
      findings: count,
    });
  }

  function runBiome(): void {
    if (!hasPackage) {
      skip("biome", "no package.json");
      return;
    }
    if (!hasBiomeConfig(cwd)) {
      skip("biome", "no biome config");
      return;
    }
    if (!isEnabled(config.tools.biome, true)) {
      skip("biome", "disabled by tools.biome");
      return;
    }
    const command = resolve("biome", cwd, paths);
    if (command === undefined) {
      skip("biome", `not installed (pinned ${TOOL_PINS.biome})`);
      return;
    }
    const pin = pinnedFailure("biome", command);
    if (pin !== undefined) {
      skip("biome", pin);
      return;
    }
    const targets = tsFiles.map((file) => file.path);
    if (targets.length === 0) {
      skip("biome", "no JavaScript/TypeScript files changed");
      return;
    }

    const result = runCommand(command, ["check", "--reporter=json", ...targets], timeoutMs);
    if (isMissing(result)) {
      skip("biome", `not installed (pinned ${TOOL_PINS.biome})`);
      return;
    }
    if (result.timedOut) {
      fail("biome", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    const parsed = parseJson(result.stdout);
    if (!isRecord(parsed) || !Array.isArray(parsed.diagnostics)) {
      fail("biome", firstLine(result.stderr || result.stdout));
      return;
    }

    let count = 0;
    for (const diagnostic of parsed.diagnostics) {
      if (!isRecord(diagnostic)) continue;
      const category = typeof diagnostic.category === "string" ? diagnostic.category : "diagnostic";
      const description =
        typeof diagnostic.message === "string"
          ? diagnostic.message
          : typeof diagnostic.description === "string"
            ? diagnostic.description
            : category;
      const location = isRecord(diagnostic.location) ? diagnostic.location : {};
      const pathField = location.path;
      const filePath =
        typeof pathField === "string"
          ? pathField
          : isRecord(pathField) && typeof pathField.file === "string"
            ? pathField.file
            : undefined;
      if (filePath === undefined) continue;
      const path = repoPath(cwd, filePath);
      if (path === undefined) continue;
      const start = isRecord(location.start) ? location.start : {};
      const span = Array.isArray(location.span) ? location.span : [];
      const offset = typeof span[0] === "number" ? span[0] : 0;
      const content = files.find((file) => file.path === path)?.content ?? "";
      const lineNumber =
        typeof start.line === "number" && start.line > 0
          ? start.line
          : lineAtOffset(content, offset);
      if (lineNumber < 1) continue;
      const severity: Severity =
        diagnostic.severity === "error" ? "major" : diagnostic.severity === "warning" ? "minor" : "nit";
      const title = cleanTitle(description);
      if (
        accept(
        makeFinding(
          `biome/${category}`,
          severity,
          "maintainability",
          path,
          lineNumber,
          title,
          description,
          `biome ${category}`,
        ),
      )
      ) {
        count += 1;
      }
    }
    record({ name: "biome", status: "ok", detail: `${count} finding(s)`, findings: count });
  }

  function runRuff(): void {
    if (pythonFiles.length === 0) {
      skip("ruff", "no Python files changed");
      return;
    }
    if (!isEnabled(config.tools.ruff, hasPyproject)) {
      skip("ruff", hasPyproject ? "disabled by tools.ruff" : "no pyproject.toml");
      return;
    }
    const command = resolve("ruff", cwd, paths);
    if (command === undefined) {
      skip("ruff", `not installed (pinned ${TOOL_PINS.ruff})`);
      return;
    }
    const pin = pinnedFailure("ruff", command);
    if (pin !== undefined) {
      skip("ruff", pin);
      return;
    }

    const result = runCommand(
      command,
      ["check", "--no-cache", "--output-format", "json", ...pythonFiles.map((file) => file.path)],
      timeoutMs,
    );
    if (isMissing(result)) {
      skip("ruff", `not installed (pinned ${TOOL_PINS.ruff})`);
      return;
    }
    if (result.timedOut) {
      fail("ruff", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    const parsed = parseJson(result.stdout);
    if (!Array.isArray(parsed)) {
      fail("ruff", firstLine(result.stderr || result.stdout));
      return;
    }

    let count = 0;
    for (const diagnostic of parsed) {
      if (!isRecord(diagnostic)) continue;
      const filePath = typeof diagnostic.filename === "string" ? diagnostic.filename : undefined;
      if (filePath === undefined) continue;
      const path = repoPath(cwd, filePath);
      if (path === undefined) continue;
      const location = isRecord(diagnostic.location) ? diagnostic.location : {};
      const lineNumber = typeof location.row === "number" ? location.row : 0;
      if (lineNumber < 1) continue;
      const code = typeof diagnostic.code === "string" ? diagnostic.code : "unknown";
      const message =
        typeof diagnostic.message === "string" ? diagnostic.message : "ruff diagnostic";
      const severity = ruffSeverity(code);
      const title = cleanTitle(message);
      if (
        accept(
        makeFinding(
          `ruff/${code}`,
          severity,
          ruffCategory(code),
          path,
          lineNumber,
          title,
          message,
          `ruff ${code}`,
        ),
      )
      ) {
        count += 1;
      }
    }
    record({ name: "ruff", status: "ok", detail: `${count} finding(s)`, findings: count });
  }

  function runMypy(): void {
    if (pythonFiles.length === 0) {
      skip("mypy", "no Python files changed");
      return;
    }
    if (!isEnabled(config.tools.mypy, hasPyproject)) {
      skip("mypy", hasPyproject ? "disabled by tools.mypy" : "no pyproject.toml");
      return;
    }
    const command = resolve("mypy", cwd, paths);
    if (command === undefined) {
      skip("mypy", `not installed (pinned ${TOOL_PINS.mypy})`);
      return;
    }
    const pin = pinnedFailure("mypy", command);
    if (pin !== undefined) {
      skip("mypy", pin);
      return;
    }

    const result = runCommand(
      command,
      ["--no-error-summary", "--show-column-numbers", ...pythonFiles.map((file) => file.path)],
      timeoutMs,
    );
    if (isMissing(result)) {
      skip("mypy", `not installed (pinned ${TOOL_PINS.mypy})`);
      return;
    }
    if (result.timedOut) {
      fail("mypy", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }

    let count = 0;
    for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
      const match = /^(.+?):(\d+):(\d+):\s+(error|warning|note):\s+(.+)$/.exec(line);
      if (match === null || match[4] === "note") continue;
      const path = repoPath(cwd, match[1] ?? "");
      if (path === undefined) continue;
      const lineNumber = Number(match[2]);
      const raw = match[5] ?? "mypy diagnostic";
      const codeMatch = /\s+\[([a-z0-9-]+)\]$/.exec(raw);
      const rule = `mypy/${codeMatch?.[1] ?? "error"}`;
      const message = codeMatch === null ? raw : raw.slice(0, codeMatch.index).trimEnd();
      const severity: Severity = match[4] === "error" ? "major" : "minor";
      const title = cleanTitle(message);
      if (
        accept(
        makeFinding(rule, severity, "bug", path, lineNumber, title, message, `mypy ${codeMatch?.[1] ?? ""}`),
      )
      ) {
        count += 1;
      }
    }
    record({ name: "mypy", status: "ok", detail: `${count} finding(s)`, findings: count });
  }

  function runSemgrep(): void {
    if (!isEnabled(config.tools.semgrep, true)) {
      skip("semgrep", "disabled by tools.semgrep");
      return;
    }
    const command = resolve("semgrep", cwd, paths);
    if (command === undefined) {
      skip("semgrep", `not installed (pinned ${TOOL_PINS.semgrep})`);
      return;
    }
    const pin = pinnedFailure("semgrep", command);
    if (pin !== undefined) {
      skip("semgrep", pin);
      return;
    }
    const ruleConfig = [".semgrep.yml", ".semgrep.yaml", "semgrep.yml", "semgrep.yaml"].find((name) =>
      existsSync(join(cwd, name)),
    );
    if (ruleConfig === undefined) {
      skip("semgrep", "no local rule config; network rules disabled");
      return;
    }
    const targets = files.filter((file) => file.status !== "deleted").map((file) => file.path);
    if (targets.length === 0) {
      skip("semgrep", "no files changed");
      return;
    }

    const result = runCommand(
      command,
      ["scan", "--quiet", "--json", "--metrics=off", "--disable-version-check", "--config", ruleConfig, ...targets],
      timeoutMs,
    );
    if (isMissing(result)) {
      skip("semgrep", `not installed (pinned ${TOOL_PINS.semgrep})`);
      return;
    }
    if (result.timedOut) {
      fail("semgrep", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    const parsed = parseJson(result.stdout);
    if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
      fail("semgrep", firstLine(result.stderr || result.stdout));
      return;
    }

    let count = 0;
    for (const match of parsed.results) {
      if (!isRecord(match)) continue;
      const checkId = typeof match.check_id === "string" ? match.check_id : "unknown";
      const filePath = typeof match.path === "string" ? match.path : undefined;
      if (filePath === undefined) continue;
      const path = repoPath(cwd, filePath);
      if (path === undefined) continue;
      const start = isRecord(match.start) ? match.start : {};
      const lineNumber = typeof start.line === "number" ? start.line : 0;
      if (lineNumber < 1) continue;
      const extra = isRecord(match.extra) ? match.extra : {};
      const message = typeof extra.message === "string" ? extra.message : checkId;
      const severity: Severity =
        extra.severity === "ERROR" ? "major" : extra.severity === "WARNING" ? "minor" : "nit";
      const category: Category =
        checkId.includes("security") || checkId.includes("secret") ? "security" : "maintainability";
      if (
        accept(
        makeFinding(
          `semgrep/${checkId}`,
          severity,
          category,
          path,
          lineNumber,
          cleanTitle(message),
          message,
          `semgrep ${checkId}`,
        ),
      )
      ) {
        count += 1;
      }
    }
    record({ name: "semgrep", status: "ok", detail: `${count} finding(s)`, findings: count });
  }

  function runGitleaks(): void {
    if (!isEnabled(config.tools.gitleaks, true)) {
      skip("gitleaks", "disabled by tools.gitleaks");
      return;
    }
    const command = resolve("gitleaks", cwd, paths);
    if (command === undefined) {
      skip("gitleaks", `not installed (pinned ${TOOL_PINS.gitleaks})`);
      return;
    }
    const pin = pinnedFailure("gitleaks", command);
    if (pin !== undefined) {
      skip("gitleaks", pin);
      return;
    }

    const result = runCommand(
      command,
      [
        "detect",
        "--no-git",
        "--source",
        cwd,
        "--report-format",
        "json",
        "--report-path",
        "-",
        "--redact",
        "--exit-code",
        "0",
      ],
      timeoutMs,
    );
    if (isMissing(result)) {
      skip("gitleaks", `not installed (pinned ${TOOL_PINS.gitleaks})`);
      return;
    }
    if (result.timedOut) {
      fail("gitleaks", `timed out after ${Math.round(timeoutMs / 1000)}s`);
      return;
    }
    const parsed = parseJsonLoose(result.stdout);
    if (!Array.isArray(parsed)) {
      fail("gitleaks", firstLine(result.stderr || result.stdout));
      return;
    }

    let count = 0;
    for (const leak of parsed) {
      if (!isRecord(leak)) continue;
      const filePath = typeof leak.File === "string" ? leak.File : undefined;
      if (filePath === undefined) continue;
      const path = repoPath(cwd, filePath);
      if (path === undefined) continue;
      const lineNumber = typeof leak.StartLine === "number" ? leak.StartLine : 0;
      if (lineNumber < 1) continue;
      const ruleId = typeof leak.RuleID === "string" ? leak.RuleID : "unknown";
      const description = typeof leak.Description === "string" ? leak.Description : ruleId;
      if (
        accept(
        makeFinding(
          `gitleaks/${ruleId}`,
          "blocker",
          "security",
          path,
          lineNumber,
          cleanTitle(`Potential secret: ${description}`),
          `gitleaks matched ${ruleId}. The secret value is redacted; rotate it before merging.`,
          `gitleaks ${ruleId}`,
        ),
      )
      ) {
        count += 1;
      }
    }
    record({ name: "gitleaks", status: "ok", detail: `${count} finding(s)`, findings: count });
  }
}

function makeFinding(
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

function resolve(name: ToolName, cwd: string, paths: ToolPaths): string | undefined {
  const explicit = paths[name];
  if (explicit !== undefined) return explicit;
  const fromEnv = process.env[`SHADOW_${name.toUpperCase()}`];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  if (name === "tsc") {
    const local = join(cwd, "node_modules", ".bin", "tsc");
    if (existsSync(local)) return local;
  }
  return Bun.which(name) ?? undefined;
}

function execute(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): ExecResult {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
    env: env ?? process.env,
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

function isMissing(result: ExecResult): boolean {
  return result.error?.code === "ENOENT";
}

function isEnabled(setting: ToolSetting, applies: boolean): boolean {
  return setting === "on" || (setting === "auto" && applies);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function parseJsonLoose(text: string): unknown {
  const first = text.indexOf("[");
  const last = text.lastIndexOf("]");
  return first >= 0 && last > first ? parseJson(text.slice(first, last + 1)) : parseJson(text);
}

function repoPath(cwd: string, candidate: string): string | undefined {
  if (candidate === "" || candidate.startsWith("<")) return undefined;
  const absolute = isAbsolute(candidate) ? candidate : join(cwd, candidate);
  const path = relative(cwd, absolute).split(sep).join("/");
  return path.startsWith("../") || path === ".." ? undefined : path;
}

function lineAtOffset(content: string, offset: number): number {
  if (offset <= 0) return content === "" ? 0 : 1;
  return content.slice(0, offset).split("\n").length;
}

function cleanTitle(value: string): string {
  const trimmed = value.trim().replace(/\.$/, "");
  return trimmed.length > 90 ? `${trimmed.slice(0, 89)}…` : trimmed;
}

function firstLine(value: string): string {
  const line = value.trim().split("\n")[0] ?? "";
  return line.length > 160 ? `${line.slice(0, 159)}…` : line || "no output";
}

function ruffSeverity(code: string): Severity {
  if (code === "F401" || code === "F811" || code === "F841" || /^[EW]\d/.test(code)) return "nit";
  if (code === "F821" || code === "F822" || code === "F823") return "major";
  if (code.startsWith("S")) return "major";
  return "minor";
}

function ruffCategory(code: string): Category {
  if (code === "F401") return "style";
  if (code.startsWith("S")) return "security";
  if (code.startsWith("F8")) return "bug";
  return "maintainability";
}

function hasEslintConfig(cwd: string): boolean {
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

function hasBiomeConfig(cwd: string): boolean {
  return ["biome.json", "biome.jsonc"].some((file) => existsSync(join(cwd, file)));
}
