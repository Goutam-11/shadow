import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  isEnabled,
  isMissing,
  isRecord,
  makeFinding,
  parseJsonLoose,
  repoPath,
  resolve,
} from "./shared.ts";

export function runGitleaks(ctx: ToolContext): void {
  const { cwd, config, paths, timeoutMs, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
