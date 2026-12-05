import type { Severity } from "../report.ts";
import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  isEnabled,
  isMissing,
  makeFinding,
  repoPath,
  resolve,
} from "./shared.ts";

export function runMypy(ctx: ToolContext): void {
  const { cwd, config, paths, timeoutMs, hasPyproject, pythonFiles, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
