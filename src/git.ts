import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/**
 * The only module that shells out to git (single-writer rule). Everything else
 * consumes the typed diff below.
 */

export type FileStatus = "added" | "modified" | "deleted";
export type SkipReason = "lockfile" | "generated" | "vendor" | "binary" | "ignored";

export interface ChangedRange {
  /** 1-based, inclusive, in the NEW file. */
  start: number;
  end: number;
}

export interface DiffFile {
  path: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  content: string;
  /** Changed ranges in the new file, capped to the review budget. */
  ranges: ChangedRange[];
  truncated: boolean;
  keptLines: number;
  totalLines: number;
}

export interface SkippedFile {
  path: string;
  reason: SkipReason;
}

export interface TruncatedFile {
  path: string;
  keptLines: number;
  totalLines: number;
}

export interface DiffResult {
  headSha: string;
  baseRef: string;
  mergeBase: string;
  files: DiffFile[];
  skipped: SkippedFile[];
  truncated: TruncatedFile[];
}

export interface ReadDiffOptions {
  cwd: string;
  baseRef?: string;
  staged?: boolean;
  ignore?: readonly string[];
}

export interface RemoteInfo {
  owner: string;
  repo: string;
}

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

const TRACKED_CAP = 500;
const UNTRACKED_CAP = 200;

const LOCKFILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "mix.lock",
  "pubspec.lock",
  "Podfile.lock",
]);

const GENERATED = [/^dist\//, /^build\//, /^out\//, /^coverage\//, /\.min\.(?:js|css)$/, /\.map$/, /\.generated\./];
const VENDOR = [/^vendor\//, /^third_party\//, /^node_modules\//, /^Pods\//];
const GLOB_CACHE = new Map<string, RegExp>();

export function readDiff(options: ReadDiffOptions): DiffResult {
  const cwd = options.cwd;
  const baseRef = options.baseRef ?? "origin/main";
  const staged = options.staged ?? false;
  const ignore = options.ignore ?? [];

  const headSha = revParse(cwd, "HEAD");
  const baseSha = revParse(cwd, baseRef);
  const mergeBase = gitText(cwd, ["merge-base", baseSha, headSha]).trim();
  if (mergeBase === "") throw new GitError(`no merge base between ${baseRef} and HEAD`);

  const diffFlags = ["--no-renames", ...(staged ? ["--cached"] : [])];
  const stats = parseNumstat(gitText(cwd, ["diff", "--numstat", ...diffFlags, mergeBase]));
  const statuses = parseNameStatus(gitText(cwd, ["diff", "--name-status", ...diffFlags, mergeBase]));

  const untracked = new Set<string>();
  if (!staged) {
    const output = gitText(cwd, ["ls-files", "--others", "--exclude-standard"]);
    for (const path of output.split("\n")) {
      if (path === "") continue;
      untracked.add(path);
      statuses.set(path, "added");
    }
  }

  const files: DiffFile[] = [];
  const skipped: SkippedFile[] = [];
  const truncated: TruncatedFile[] = [];

  for (const [path, status] of statuses) {
    const isUntracked = untracked.has(path);
    const stat = stats.get(path) ?? { additions: 0, deletions: 0, binary: false };
    let binary = stat.binary;

    if (isUntracked) {
      const buffer = readFileSync(join(cwd, path));
      if (buffer.includes(0)) binary = true;
    }

    const reason = classify(path, binary, ignore);
    if (reason !== undefined) {
      skipped.push({ path, reason });
      continue;
    }

    let content = "";
    let ranges: ChangedRange[] = [];
    let totalLines = stat.additions + stat.deletions;
    let additions = stat.additions;

    if (status !== "deleted") {
      const buffer = readFileSync(join(cwd, path));
      if (buffer.includes(0)) {
        skipped.push({ path, reason: "binary" });
        continue;
      }
      content = buffer.toString("utf8");

      if (isUntracked) {
        totalLines = countLines(content);
        additions = totalLines;
        ranges = totalLines > 0 ? [{ start: 1, end: totalLines }] : [];
      } else {
        ranges = changedRanges(cwd, mergeBase, path, staged);
      }
    }

    const cap = isUntracked ? UNTRACKED_CAP : TRACKED_CAP;
    const keptLines = Math.min(totalLines, cap);
    if (totalLines > cap) truncated.push({ path, keptLines, totalLines });

    files.push({
      path,
      status,
      additions,
      deletions: stat.deletions,
      content,
      ranges: capRanges(ranges, keptLines),
      truncated: totalLines > cap,
      keptLines,
      totalLines,
    });
  }

  return { headSha, baseRef, mergeBase, files, skipped, truncated };
}

/** HEAD commit of the checkout. */
export function readHead(cwd: string): string {
  return revParse(cwd, "HEAD");
}

/** Resolve a commit, or `undefined` when the object is absent from this clone. */
export function readCommit(cwd: string, ref: string): string | undefined {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0) return undefined;
  const sha = result.stdout.trim();
  return sha === "" ? undefined : sha;
}

/** True only when `ancestor` is a reachable commit and an ancestor of `descendant`. */
export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd });
  if (result.error) throw new GitError(`git merge-base --is-ancestor failed: ${result.error.message}`);
  return result.status === 0;
}

export function countCommits(cwd: string, from: string, to: string): number {
  const output = gitText(cwd, ["rev-list", "--count", `${from}..${to}`]).trim();
  return output === "" ? 0 : Number(output);
}

export function currentBranch(cwd: string): string {
  return gitText(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
}

/** Parse the `origin` remote into owner/repo when it is a GitHub URL. */
export function readRemote(cwd: string): RemoteInfo | undefined {
  let url: string;
  try {
    url = gitText(cwd, ["remote", "get-url", "origin"]).trim();
  } catch {
    return undefined;
  }

  const https = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (https !== null) return { owner: https[1] ?? "", repo: https[2] ?? "" };

  const ssh = /^git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
  if (ssh !== null) return { owner: ssh[1] ?? "", repo: ssh[2] ?? "" };

  return undefined;
}

function revParse(cwd: string, ref: string): string {
  const result = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd,
    encoding: "utf8",
  });
  if (result.status !== 0 || result.stdout.trim() === "") {
    throw new GitError(`base ref not found: ${ref}`);
  }
  return result.stdout.trim();
}

function gitText(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new GitError(`git ${args[0] ?? ""} failed: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new GitError(`git ${args.join(" ")} failed${detail === "" ? "" : `: ${detail}`}`);
  }
  return result.stdout;
}

function parseNumstat(output: string): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const stats = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const line of output.split("\n")) {
    if (line === "") continue;
    const first = line.indexOf("\t");
    const second = line.indexOf("\t", first + 1);
    if (first < 0 || second < 0) continue;
    const added = line.slice(0, first);
    const deleted = line.slice(first + 1, second);
    const path = line.slice(second + 1);
    stats.set(path, {
      additions: added === "-" ? 0 : Number(added),
      deletions: deleted === "-" ? 0 : Number(deleted),
      binary: added === "-" || deleted === "-",
    });
  }
  return stats;
}

function parseNameStatus(output: string): Map<string, FileStatus> {
  const statuses = new Map<string, FileStatus>();
  for (const line of output.split("\n")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const code = line.slice(0, tab);
    const path = line.slice(tab + 1);
    statuses.set(path, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified");
  }
  return statuses;
}

function changedRanges(
  cwd: string,
  mergeBase: string,
  path: string,
  staged: boolean,
): ChangedRange[] {
  const output = gitText(cwd, [
    "diff",
    "--unified=0",
    "--no-renames",
    ...(staged ? ["--cached"] : []),
    mergeBase,
    "--",
    path,
  ]);
  const ranges: ChangedRange[] = [];
  for (const line of output.split("\n")) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match === null) continue;
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) ranges.push({ start, end: start + count - 1 });
  }
  return ranges;
}

function capRanges(ranges: readonly ChangedRange[], keptLines: number): ChangedRange[] {
  const capped: ChangedRange[] = [];
  let remaining = keptLines;
  for (const range of ranges) {
    if (remaining <= 0) break;
    const length = range.end - range.start + 1;
    if (length <= remaining) {
      capped.push({ ...range });
      remaining -= length;
    } else {
      capped.push({ start: range.start, end: range.start + remaining - 1 });
      remaining = 0;
    }
  }
  return capped;
}

function classify(
  path: string,
  binary: boolean,
  ignore: readonly string[],
): SkipReason | undefined {
  const base = path.split("/").pop() ?? path;
  if (LOCKFILES.has(base) || base.endsWith(".lock")) return "lockfile";
  if (GENERATED.some((pattern) => pattern.test(path))) return "generated";
  if (VENDOR.some((pattern) => pattern.test(path))) return "vendor";
  if (binary) return "binary";
  if (ignore.some((pattern) => matchesGlob(path, pattern))) return "ignored";
  return undefined;
}

function matchesGlob(path: string, pattern: string): boolean {
  let regex = GLOB_CACHE.get(pattern);
  if (regex === undefined) {
    regex = compileGlob(pattern);
    GLOB_CACHE.set(pattern, regex);
  }
  return regex.test(path);
}

function compileGlob(pattern: string): RegExp {
  const normalised = pattern.replace(/\\/g, "/");
  let body = "";
  let index = 0;
  while (index < normalised.length) {
    const char = normalised[index] ?? "";
    if (char === "*") {
      if (normalised[index + 1] === "*") {
        index += 2;
        if (normalised[index] === "/") {
          body += "(?:.*/)?";
          index += 1;
        } else {
          body += ".*";
        }
      } else {
        body += "[^/]*";
        index += 1;
      }
    } else if (char === "?") {
      body += "[^/]";
      index += 1;
    } else {
      body += escapeRegExp(char);
      index += 1;
    }
  }
  const anchored = normalised.includes("/");
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}$`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countLines(content: string): number {
  if (content === "") return 0;
  const lines = content.split("\n");
  return content.endsWith("\n") ? lines.length - 1 : lines.length;
}
