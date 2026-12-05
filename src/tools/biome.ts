import type { Severity } from "../report.ts";
import type { ToolContext } from "./context.ts";
import {
  TOOL_PINS,
  cleanTitle,
  firstLine,
  hasBiomeConfig,
  isEnabled,
  isMissing,
  isRecord,
  lineAtOffset,
  makeFinding,
  parseJson,
  repoPath,
  resolve,
} from "./shared.ts";

export function runBiome(ctx: ToolContext): void {
  const { cwd, files, config, paths, timeoutMs, hasPackage, tsFiles, runCommand, pinnedFailure, accept, record, skip, fail } = ctx;

  if (!hasPackage) {
    skip("biome", "no package.json");
    return;
  }
  if (!isEnabled(config.tools.biome, true)) {
    skip("biome", "disabled by tools.biome");
    return;
  }
  if (!hasBiomeConfig(cwd)) {
    skip("biome", "no biome config");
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
