import type { Severity } from "../report.ts";
import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  isMissing,
  makeFinding,
  repoPath,
  resolve,
} from "./shared.ts";

export function runTsc(ctx: ToolContext): void {
  const { cwd, paths, timeoutMs, hasPackage, tsFiles, inDiff, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
  let parsed = 0;
  let outside = 0;
  for (const line of `${result.stdout}\n${result.stderr}`.split("\n")) {
    const match =
      /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/.exec(line) ??
      /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s+(.+)$/.exec(line);
    if (match === null) continue;
    const path = repoPath(cwd, match[1] ?? "");
    if (path === undefined) continue;
    const lineNumber = Number(match[2]);
    parsed += 1;
    if (!inDiff(path, lineNumber)) {
      outside += 1;
      continue;
    }
    const severity: Severity = match[4] === "error" ? "major" : "minor";
    const rule = `tsc/${match[5] ?? "TS0000"}`;
    const title = cleanTitle(match[6] ?? "TypeScript diagnostic");
    if (accept(makeFinding(rule, severity, "bug", path, lineNumber, title, title, `tsc ${match[5] ?? ""}`))) {
      count += 1;
    }
  }
  if (parsed === 0) {
    record({
      name: "tsc",
      status: "failed",
      detail: firstLine(result.stderr || result.stdout),
      findings: 0,
    });
    return;
  }
  const detail =
    count > 0
      ? `${count} diagnostic(s)`
      : outside > 0
        ? `0 finding(s) in diff; ${outside} diagnostic(s) outside changed lines`
        : "0 finding(s) in diff";
  record({
    name: "tsc",
    status: "ok",
    detail,
    findings: count,
  });
}
