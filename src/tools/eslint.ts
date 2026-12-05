import type { Severity } from "../report.ts";
import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  hasEslintConfig,
  isEnabled,
  isMissing,
  isRecord,
  makeFinding,
  parseJson,
  repoPath,
  resolve,
} from "./shared.ts";

export function runEslint(ctx: ToolContext): void {
  const { cwd, files, config, paths, timeoutMs, hasPackage, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

  if (!hasPackage) {
    skip("eslint", "no package.json");
    return;
  }
  if (!isEnabled(config.tools.eslint, true)) {
    skip("eslint", "disabled by tools.eslint");
    return;
  }
  if (!hasEslintConfig(cwd)) {
    skip("eslint", "no eslint config");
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
