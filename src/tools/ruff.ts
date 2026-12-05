import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  isEnabled,
  isMissing,
  isRecord,
  makeFinding,
  parseJson,
  repoPath,
  resolve,
  ruffCategory,
  ruffSeverity,
} from "./shared.ts";

export function runRuff(ctx: ToolContext): void {
  const { cwd, config, paths, timeoutMs, hasPyproject, pythonFiles, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
