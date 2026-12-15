import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Category, Severity } from "../report.ts";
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
} from "./shared.ts";

function sameRulesFile(target: string, source: string): boolean {
  try {
    return readFileSync(target).equals(readFileSync(source));
  } catch {
    return false;
  }
}

export function runSemgrep(ctx: ToolContext): void {
  const { cwd, files, config, paths, timeoutMs, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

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
  // review.yml copies shadow's .semgrep.yml into a consumer checkout with no
  // local rules and passes the source path here. Label the note only when the
  // local rule file is byte-identical to that shadow source.
  const environment = ctx.env ?? process.env;
  const fallbackSource = environment.SHADOW_SEMGREP_SOURCE;
  const shadowRules =
    environment.SHADOW_SEMGREP_FALLBACK === "true" &&
    ruleConfig === ".semgrep.yml" &&
    typeof fallbackSource === "string" &&
    fallbackSource !== "" &&
    sameRulesFile(
      join(cwd, ruleConfig),
      isAbsolute(fallbackSource) ? fallbackSource : join(cwd, fallbackSource),
    );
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
    const metadata = isRecord(extra.metadata) ? extra.metadata : {};
    // A rule opts into a report severity through metadata; the fallback is
    // Semgrep's own ERROR/WARNING/INFO level. Never key this off the id: a
    // rule rename must not change whether a finding gates the check.
    const declared = metadata.shadow_severity;
    const severity: Severity =
      declared === "blocker" || declared === "major" || declared === "minor" || declared === "nit"
        ? declared
        : extra.severity === "ERROR"
          ? "major"
          : extra.severity === "WARNING"
            ? "minor"
            : "nit";
    const category: Category =
      metadata.category === "security" || /security|secret|credential/.test(checkId)
        ? "security"
        : "maintainability";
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
  record({
    name: "semgrep",
    status: "ok",
    detail: `${count} finding(s)${shadowRules ? "; using shadow's rules (no target config)" : ""}`,
    findings: count,
  });
}
