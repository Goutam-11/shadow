import type { Severity } from "../report.ts";
import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  isEnabled,
  isMissing,
  makeFinding,
  repoPath,
  resolve,
} from "./shared.ts";

export function runMypy(ctx: ToolContext): void {
  const { cwd, config, paths, timeoutMs, hasPyproject, pythonFiles, inDiff, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
  if (result.status === 0) {
    record({ name: "mypy", status: "ok", detail: "clean", findings: 0 });
    return;
  }

  let count = 0;
  let parsed = 0;
  let outside = 0;
  for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
    const match = /^(.+?):(\d+):(\d+):\s+(error|warning|note):\s+(.+)$/.exec(line);
    if (match === null || match[4] === "note") continue;
    const path = repoPath(cwd, match[1] ?? "");
    if (path === undefined) continue;
    const lineNumber = Number(match[2]);
    parsed += 1;
    if (!inDiff(path, lineNumber)) {
      outside += 1;
      continue;
    }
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
  if (result.status !== 1 || parsed === 0) {
    fail("mypy", firstLine(result.stderr || result.stdout));
    return;
  }
  const detail =
    count > 0
      ? `${count} finding(s)`
      : outside > 0
        ? `0 finding(s) in diff; ${outside} diagnostic(s) outside changed lines`
        : "0 finding(s) in diff";
  record({ name: "mypy", status: "ok", detail, findings: count });
}
