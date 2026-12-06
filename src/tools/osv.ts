import type { DiffFile } from "../git.ts";
import type { Finding, Severity } from "../report.ts";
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

/**
 * Dependency CVEs via `osv-scanner` (D12, P4). The scanner is optional: a
 * missing binary, an unpinned version or an offline run is a clean skip with
 * a note, never a failed review. Only changed manifests/lockfiles are scanned,
 * and a result anchors on a line inside the changed hunks.
 */
export const OSV_TARGET_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "requirements.txt",
  "poetry.lock",
  "Pipfile.lock",
  "uv.lock",
  "pdm.lock",
  "go.mod",
  "go.sum",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "packages.lock.json",
  "paket.lock",
  "pubspec.lock",
  "mix.lock",
  "Podfile.lock",
  "flake.lock",
  "gradle.lockfile",
  "pom.xml",
]);

export function isOsvTarget(path: string): boolean {
  const base = path.split("/").pop() ?? path;
  return OSV_TARGET_BASENAMES.has(base);
}

/**
 * Map `osv-scanner --format json` output to findings. The scanner reports one
 * source per manifest/lockfile and packages without line numbers, so the line
 * comes from the file itself: the package name/version pair, the version line,
 * or the package key. Results are deduplicated by advisory group so a CVE and
 * its GHSA alias do not produce two comments.
 */
export function osvFindings(
  cwd: string,
  files: readonly DiffFile[],
  parsed: unknown,
): Finding[] {
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) return [];

  const byPath = new Map(files.map((file) => [file.path, file]));
  const findings: Finding[] = [];

  for (const result of parsed.results) {
    if (!isRecord(result)) continue;
    const source = isRecord(result.source) ? result.source : {};
    const rawPath = typeof source.path === "string" ? source.path : undefined;
    if (rawPath === undefined) continue;
    const path = repoPath(cwd, rawPath);
    if (path === undefined) continue;
    const file = byPath.get(path);
    if (file === undefined) continue;

    const packages = Array.isArray(result.packages) ? result.packages : [];
    for (const entry of packages) {
      if (!isRecord(entry)) continue;
      const pkg = isRecord(entry.package) ? entry.package : {};
      const name = typeof pkg.name === "string" ? pkg.name : "";
      const version = typeof pkg.version === "string" ? pkg.version : "";
      if (name === "") continue;

      const vulnerabilities = (Array.isArray(entry.vulnerabilities) ? entry.vulnerabilities : []).filter(
        isRecord,
      );
      if (vulnerabilities.length === 0) continue;
      const byId = new Map<string, Record<string, unknown>>();
      for (const vulnerability of vulnerabilities) {
        if (typeof vulnerability.id === "string") byId.set(vulnerability.id, vulnerability);
      }

      const line = anchorLine(file, name, version);
      if (line === undefined) continue;

      const groups = (Array.isArray(entry.groups) ? entry.groups : []).filter(isRecord);
      const emitted = new Set<string>();
      const units =
        groups.length > 0
          ? groups
          : [...byId.keys()].map((id) => ({ ids: [id] }) as Record<string, unknown>);
      for (const group of units) {
        const ids = (Array.isArray(group.ids) ? group.ids : []).filter(
          (id): id is string => typeof id === "string",
        );
        const primary = ids.find((id) => byId.has(id)) ?? ids[0];
        if (primary === undefined || emitted.has(primary)) continue;
        emitted.add(primary);

        const vulnerability = byId.get(primary);
        const summary =
          vulnerability !== undefined && typeof vulnerability.summary === "string"
            ? vulnerability.summary
            : primary;
        const aliases = new Set<string>(ids);
        if (vulnerability !== undefined && Array.isArray(vulnerability.aliases)) {
          for (const alias of vulnerability.aliases) {
            if (typeof alias === "string") aliases.add(alias);
          }
        }
        aliases.delete(primary);
        const fixed = fixedVersion(vulnerability);
        const body = [
          `${name}@${version} is affected by ${primary}.`,
          summary.endsWith(".") ? summary : `${summary}.`,
          aliases.size > 0 ? `Also published as ${[...aliases].join(", ")}.` : "",
          fixed === undefined
            ? "No fixed version is published; use a replacement or a documented mitigation."
            : `Upgrade past ${fixed}.`,
          `Advisory: https://osv.dev/vulnerability/${primary}`,
        ]
          .filter((part) => part !== "")
          .join(" ");

        findings.push(
          makeFinding(
            `osv/${primary}`,
            osvSeverity(vulnerability, group),
            "security",
            path,
            line,
            cleanTitle(`Vulnerable dependency: ${name}@${version} — ${summary}`),
            body,
            `osv-scanner ${primary}`,
          ),
        );
      }
    }
  }

  return findings;
}

export function runOsv(ctx: ToolContext): void {
  const { cwd, files, config, paths, timeoutMs, runCommand, pinnedFailure, accept, record, skip, fail } =
    ctx;

  if (!isEnabled(config.tools.osv, true)) {
    skip("osv", "disabled by tools.osv");
    return;
  }
  const targets = files.filter((file) => file.status !== "deleted" && isOsvTarget(file.path));
  if (targets.length === 0) {
    skip("osv", "no manifests or lockfiles changed");
    return;
  }
  const command = resolve("osv", cwd, paths);
  if (command === undefined) {
    skip("osv", `not installed (pinned ${TOOL_PINS.osv})`);
    return;
  }
  const pin = pinnedFailure("osv", command);
  if (pin !== undefined) {
    skip("osv", pin);
    return;
  }

  const args = [
    "scan",
    "source",
    "--format=json",
    "--verbosity=error",
    "--no-resolve",
    ...targets.flatMap((file) => ["-L", file.path]),
  ];
  const result = runCommand(command, args, timeoutMs);
  if (isMissing(result)) {
    skip("osv", `not installed (pinned ${TOOL_PINS.osv})`);
    return;
  }
  if (result.timedOut) {
    fail("osv", `timed out after ${Math.round(timeoutMs / 1000)}s`);
    return;
  }

  // A network failure still prints `{"results":[]}` (status 127) on some
  // versions, so the stderr marker — not the JSON — decides offline.
  const offline = looksOffline(result.stderr);
  const parsed = parseJson(result.stdout);
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    if (offline) {
      skip("osv", `vulnerability database unavailable — ${firstLine(result.stderr || result.stdout)}`);
      return;
    }
    if (result.status === 128) {
      skip("osv", "no packages found in changed manifests");
      return;
    }
    fail("osv", firstLine(result.stderr || result.stdout));
    return;
  }

  let count = 0;
  for (const finding of osvFindings(cwd, files, parsed)) {
    if (accept(finding)) count += 1;
  }
  if (offline && count === 0) {
    skip("osv", `vulnerability database unavailable — ${firstLine(result.stderr || result.stdout)}`);
    return;
  }
  record({
    name: "osv",
    status: "ok",
    detail: offline ? `${count} finding(s) (database partially unavailable)` : `${count} finding(s)`,
    findings: count,
  });
}

function anchorLine(file: DiffFile, name: string, version: string): number | undefined {
  // A dependency finding only exists when it can point at a changed line.
  // Falling back outside the hunks would produce a finding the report cannot
  // anchor and `accept` would silently drop.
  return packageLines(file.content, name, version).find((line) =>
    file.ranges.some((range) => line >= range.start && line <= range.end),
  );
}

/** Line candidates for a package, best anchor first. */
function packageLines(content: string, name: string, version: string): number[] {
  if (content === "") return [];
  const lines = content.split("\n");
  // A substring match would let `lodash` anchor on `lodash.merge`; `/`, quotes
  // and `@` stay valid delimiters so scoped and lockfile names still match.
  const namePattern = new RegExp(
    `(^|[^A-Za-z0-9_.-])${escapeRegExp(name)}(?![A-Za-z0-9_.-])`,
  );
  const versionPattern =
    version === "" ? undefined : new RegExp(`(?<![\\d.])${escapeRegExp(version)}(?![\\d.])`);
  const candidates: number[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (!namePattern.test(line)) continue;
    if (versionPattern?.test(line)) {
      candidates.push(index + 1);
      continue;
    }
    if (versionPattern !== undefined) {
      const limit = Math.min(lines.length - 1, index + 6);
      for (let next = index + 1; next <= limit; next += 1) {
        if (versionPattern.test(lines[next] ?? "")) {
          candidates.push(next + 1);
          break;
        }
      }
    }
    candidates.push(index + 1);
  }

  return [...new Set(candidates)];
}

function osvSeverity(
  vulnerability: Record<string, unknown> | undefined,
  group: Record<string, unknown>,
): Severity {
  const database =
    vulnerability !== undefined && isRecord(vulnerability.database_specific)
      ? vulnerability.database_specific
      : {};
  const label = typeof database.severity === "string" ? database.severity.toUpperCase() : "";
  if (label === "CRITICAL") return "blocker";
  if (label === "HIGH") return "major";
  if (label === "MODERATE" || label === "MEDIUM") return "minor";
  if (label === "LOW") return "nit";

  const score = Number(group.max_severity);
  if (Number.isFinite(score)) {
    if (score >= 9) return "blocker";
    if (score >= 7) return "major";
    if (score >= 4) return "minor";
    return "nit";
  }
  return "minor";
}

function fixedVersion(vulnerability: Record<string, unknown> | undefined): string | undefined {
  if (vulnerability === undefined || !Array.isArray(vulnerability.affected)) return undefined;
  for (const entry of vulnerability.affected) {
    if (!isRecord(entry) || !Array.isArray(entry.ranges)) continue;
    for (const range of entry.ranges) {
      if (!isRecord(range) || !Array.isArray(range.events)) continue;
      for (const event of range.events) {
        if (isRecord(event) && typeof event.fixed === "string") return event.fixed;
      }
    }
  }
  return undefined;
}

function looksOffline(stderr: string): boolean {
  // Only stderr: the JSON on stdout can legitimately mention the database host,
  // and that must not downgrade a successful zero-finding scan to a skip.
  return /(?:max retries exceeded|no such host|connection refused|network is unreachable|proxyconnect|dial tcp|context deadline exceeded|tls handshake timeout)/i.test(
    stderr,
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
