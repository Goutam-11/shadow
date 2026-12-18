import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * The only module that shells out to git (single-writer rule). Everything else
 * consumes the typed diff below.
 */

export type FileStatus = "added" | "modified" | "deleted";
export type SkipReason =
  | "lockfile"
  | "generated"
  | "vendor"
  | "binary"
  | "ignored"
  | "env"
  | "prompt_budget"
  | "outside";

export interface ChangedRange {
  /** 1-based, inclusive, in the NEW file. */
  start: number;
  end: number;
}

export interface RemovedLine {
  /** 1-based, inclusive, in the OLD file. */
  line: number;
  /** Old-side text without the leading `-`. */
  text: string;
  /**
   * New-side line after which this removal sits in diff order; 0 is before
   * the first new line. Optional for callers that only need display data.
   */
  afterLine?: number;
}

export interface DiffFile {
  path: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  content: string;
  /** Changed ranges in the new file, capped to the review budget. */
  ranges: ChangedRange[];
  /**
   * Old-side lines removed by the diff, with old line numbers, in diff order.
   * Findings still anchor only to new-side `ranges`; these are review context.
   */
  removedLines?: RemovedLine[];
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
  /**
   * Include tracked `.env`/`.env.*` files in the reviewable diff. Untracked
   * env files are always skipped; the default excludes both to keep secrets
   * out of prompts. Only set this from owner config (`review.allowEnv`).
   */
  allowEnv?: boolean;
}

export interface RemoteInfo {
  owner: string;
  repo: string;
}

export interface GrepMatch {
  path: string;
  /** 1-based line in the working-tree file. */
  line: number;
  text: string;
}

export interface GrepOptions {
  /** Treat the pattern as a fixed string instead of an extended regex. */
  fixed?: boolean;
  /** Match whole words only. */
  word?: boolean;
  /** Restrict the search to these paths (git pathspecs). */
  pathspec?: readonly string[];
  maxMatches?: number;
}

export interface RepoFile {
  /** Repo-relative, POSIX separators. */
  path: string;
  content: string;
  /** Number of lines in `content`. */
  lines: number;
}

export interface ReadRepoFileOptions {
  /** Refuse to read larger files; context retrieval has no use for them. */
  maxBytes?: number;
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
  const allowEnv = options.allowEnv ?? false;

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
    let untrackedBuffer: Buffer | undefined;

    if (isUntracked) {
      untrackedBuffer = readContainedWorkingFile(cwd, path);
      if (untrackedBuffer === undefined) {
        skipped.push({ path, reason: "outside" });
        continue;
      }
      if (untrackedBuffer.includes(0)) binary = true;
    }

    const reason = classify(path, binary, ignore, { tracked: !isUntracked, allowEnv });
    if (reason !== undefined) {
      skipped.push({ path, reason });
      continue;
    }

    let content = "";
    let ranges: ChangedRange[] = [];
    let removedLines: RemovedLine[] = [];
    let totalLines = stat.additions + stat.deletions;
    let additions = stat.additions;

    if (status !== "deleted") {
      const buffer = isUntracked
        ? untrackedBuffer
        : staged
          ? indexFile(cwd, path)
          : readContainedWorkingFile(cwd, path);
      if (buffer === undefined) {
        skipped.push({ path, reason: "outside" });
        continue;
      }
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
        const parsed = parseUnifiedDiff(cwd, mergeBase, path, staged);
        ranges = parsed.ranges;
        removedLines = parsed.removedLines;
      }
    } else {
      removedLines = parseUnifiedDiff(cwd, mergeBase, path, staged).removedLines;
    }

    const cap = isUntracked ? UNTRACKED_CAP : TRACKED_CAP;
    const keptLines = Math.min(totalLines, cap);
    if (totalLines > cap) truncated.push({ path, keptLines, totalLines });
    const newTotal = ranges.reduce(
      (sum, range) => sum + (range.end - range.start + 1),
      0,
    );
    const removedTotal = removedLines.length;
    let newBudget = keptLines;
    let removedBudget = keptLines;
    if (newTotal + removedTotal > keptLines && newTotal > 0 && removedTotal > 0) {
      // Split the shared D15 budget proportionally, but reserve a floor of up
      // to a quarter of the budget for removals so a large addition cannot
      // starve a dropped guard or check out of the prompt.
      const removedFloor = Math.min(removedTotal, Math.floor(keptLines / 4));
      const proportional = Math.ceil((keptLines * removedTotal) / (newTotal + removedTotal));
      removedBudget = Math.min(
        removedTotal,
        Math.max(1, removedFloor, proportional),
        keptLines,
      );
      newBudget = Math.max(0, keptLines - removedBudget);
    }

    files.push({
      path,
      status,
      additions,
      deletions: stat.deletions,
      content,
      ranges: capRanges(ranges, newBudget),
      removedLines: removedLines.slice(0, removedBudget),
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

/**
 * True only when `path`'s content is byte-identical to its content at `sha`.
 *
 * The recorded revision is compared with the working tree (falling back to
 * HEAD when the file is absent from the checkout), because a local review runs
 * on the working tree. An unknown `sha`, a path that did not exist at that
 * revision, or a path outside `cwd` is not "unchanged": dismissal re-opens
 * instead of hiding a finding it cannot prove.
 */
export function contentUnchangedSince(cwd: string, path: string, sha: string): boolean {
  const commit = readCommit(cwd, sha);
  if (commit === undefined) return false;
  return contentUnchangedAtCommit(cwd, path, commit);
}

/**
 * `contentUnchangedSince` with an already-resolved commit, so callers that had
 * to resolve the sha (e.g. to tell an unknown sha from a changed path) do not
 * spawn `git rev-parse` twice.
 */
export function contentUnchangedAtCommit(cwd: string, path: string, commit: string): boolean {
  if (!isRepoRelativePath(path)) return false;

  const recorded = revisionFile(cwd, commit, path);
  if (recorded === undefined) return false;

  const current = workingFile(cwd, path) ?? revisionFile(cwd, "HEAD", path);
  return current !== undefined && recorded.equals(current);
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

/**
 * Tracked and untracked-but-not-ignored paths, repo-relative with POSIX
 * separators. Read-only: `git ls-files` never touches the index.
 */
export function listRepoFiles(cwd: string): string[] {
  const output = gitText(cwd, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  return output
    .split("\u0000")
    .filter((path) => path !== "")
    .map((path) => path.split(sep).join("/"));
}

/**
 * `git grep -n` over the working tree (the single-writer rule lives here, so
 * callers never spawn git themselves). No matches is an empty list, not an
 * error; `-I` skips binary files. The pattern is passed with `-e`, so a symbol
 * or path that starts with `-` is safe.
 */
export function grepRepo(cwd: string, pattern: string, options: GrepOptions = {}): GrepMatch[] {
  if (pattern === "") return [];
  const maxMatches = options.maxMatches ?? 200;
  const args = ["grep", "--no-color", "-n", "-I"];
  if (options.word === true) args.push("-w");
  args.push(options.fixed === true ? "-F" : "-E", "-e", pattern, "--");
  if (options.pathspec !== undefined) args.push(...options.pathspec);

  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new GitError(`git grep failed: ${result.error.message}`);
  // 1 means "no match" for git grep, not a failure.
  if (result.status === 1) return [];
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new GitError(`git grep failed${detail === "" ? "" : `: ${detail}`}`);
  }

  const matches: GrepMatch[] = [];
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    const match = /^(.+?):(\d+):(.*)$/.exec(line);
    if (match === null) continue;
    const path = match[1] ?? "";
    const number = Number(match[2]);
    if (path === "" || !Number.isFinite(number)) continue;
    matches.push({ path: path.split(sep).join("/"), line: number, text: match[3] ?? "" });
    if (matches.length >= maxMatches) break;
  }
  return matches;
}

/**
 * Read one repo file for context retrieval. Returns `undefined` for a missing
 * file, a directory, a binary file, an oversized file, or any path that
 * resolves outside `cwd` (a `..` segment or a symlink that escapes the repo).
 */
export function readRepoFile(
  cwd: string,
  path: string,
  options: ReadRepoFileOptions = {},
): RepoFile | undefined {
  const contained = containedFilePath(cwd, path);
  if (contained === undefined) return undefined;

  const maxBytes = options.maxBytes ?? 256 * 1024;
  let size: number;
  try {
    const stat = lstatSync(contained.realFile);
    if (!stat.isFile()) return undefined;
    size = stat.size;
  } catch {
    return undefined;
  }
  if (size > maxBytes) return undefined;

  const buffer = readFileSync(contained.realFile);
  const probe = buffer.subarray(0, 8_192);
  if (probe.includes(0)) return undefined;

  const content = buffer.toString("utf8");
  return {
    path: contained.relPath.split(sep).join("/"),
    content,
    lines: countLines(content),
  };
}

/**
 * Resolve a repo-relative path to a real file contained in `cwd`, refusing
 * absolute/escaping paths and symlinks whose target leaves the repository.
 */
function containedFilePath(
  cwd: string,
  path: string,
): { relPath: string; realFile: string } | undefined {
  if (path === "" || path.includes("\u0000") || isAbsolute(path)) return undefined;
  const resolved = resolve(cwd, path);
  const relPath = relative(cwd, resolved);
  if (relPath === "" || relPath.startsWith("..") || isAbsolute(relPath)) return undefined;

  let realRoot: string;
  let realFile: string;
  try {
    realRoot = realpathSync(cwd);
    realFile = realpathSync(resolved);
  } catch {
    return undefined;
  }
  if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${sep}`)) return undefined;
  return { relPath, realFile };
}

function readContainedWorkingFile(cwd: string, path: string): Buffer | undefined {
  const contained = containedFilePath(cwd, path);
  if (contained === undefined) return undefined;
  try {
    const stat = lstatSync(contained.realFile);
    if (!stat.isFile()) return undefined;
    return readFileSync(contained.realFile);
  } catch {
    return undefined;
  }
}

/** The staged (index) bytes of `path`, or `undefined` when absent from the index. */
function indexFile(cwd: string, path: string): Buffer | undefined {
  if (!isRepoRelativePath(path)) return undefined;
  const result = spawnSync("git", ["show", `:${path}`], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new GitError(`git show :${path} failed: ${result.error.message}`);
  return result.status === 0 ? result.stdout : undefined;
}

/**
 * Read a repo-relative file as text at `revision` (a commit-ish), without
 * touching the working tree. Returns `undefined` when the path does not exist
 * at that revision; an unknown revision is an error so callers do not
 * silently fall back to the head checkout. Read-only: `git show` only.
 */
export function readFileAtRevision(
  cwd: string,
  revision: string,
  path: string,
): string | undefined {
  if (!isRepoRelativePath(path)) return undefined;
  const commit = readCommit(cwd, revision);
  if (commit === undefined) throw new GitError(`unknown revision: ${revision}`);
  const buffer = revisionFile(cwd, commit, path);
  return buffer?.toString("utf8");
}

/**
 * The D15 skip classifier, exported so context retrieval applies exactly the
 * same lockfile/generated/vendor/ignore rules as the diff.
 */
export function skipReasonFor(
  path: string,
  options: {
    ignore?: readonly string[];
    binary?: boolean;
    tracked?: boolean;
    allowEnv?: boolean;
  } = {},
): SkipReason | undefined {
  return classify(path, options.binary ?? false, options.ignore ?? [], {
    tracked: options.tracked ?? false,
    allowEnv: options.allowEnv ?? false,
  });
}

/** Shared repo-relative glob matcher for ignore globs and review.paths. */
export function matchesRepoGlob(path: string, pattern: string): boolean {
  return matchesGlob(path, pattern);
}

/** The bytes of `path` at `commit`, or `undefined` when the path did not exist there. */
function revisionFile(cwd: string, commit: string, path: string): Buffer | undefined {
  if (!isRepoRelativePath(path)) return undefined;
  const result = spawnSync("git", ["show", `${commit}:${path}`], {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new GitError(`git show failed: ${result.error.message}`);
  return result.status === 0 ? result.stdout : undefined;
}

/** The working-tree bytes of `path`, or `undefined` when it is absent or outside `cwd`. */
function workingFile(cwd: string, path: string): Buffer | undefined {
  if (!isRepoRelativePath(path)) return undefined;
  const contained = containedFilePath(cwd, path);
  if (contained === undefined) return undefined;
  try {
    return readFileSync(contained.realFile);
  } catch {
    return undefined;
  }
}

/** Only a POSIX repo-relative path is allowed to reach `git show` or the filesystem. */
function isRepoRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\0")) return false;
  return !path.split("/").includes("..");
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

function parseUnifiedDiff(
  cwd: string,
  mergeBase: string,
  path: string,
  staged: boolean,
): { ranges: ChangedRange[]; removedLines: RemovedLine[] } {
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
  const removedLines: RemovedLine[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let newCount = 0;
  let newStart = 0;
  for (const line of output.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header !== null) {
      inHunk = true;
      oldLine = Number(header[1]);
      newStart = Number(header[3]);
      newCount = header[4] === undefined ? 1 : Number(header[4]);
      newLine = newStart;
      if (newCount > 0) ranges.push({ start: newStart, end: newStart + newCount - 1 });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("-")) {
      // With --unified=0 the new side of a pure deletion hunk has count 0;
      // its insertion point is after `newStart`, not before it.
      removedLines.push({
        line: oldLine,
        text: line.slice(1),
        afterLine: newCount === 0 ? newStart : newLine - 1,
      });
      oldLine += 1;
    } else if (line.startsWith("+")) {
      newLine += 1;
    } else if (line.startsWith(" ")) {
      oldLine += 1;
      newLine += 1;
    }
  }
  return { ranges, removedLines };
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
  options: { tracked: boolean; allowEnv: boolean },
): SkipReason | undefined {
  const base = path.split("/").pop() ?? path;
  if (isEnvFile(base) && !(options.tracked && options.allowEnv)) return "env";
  if (LOCKFILES.has(base) || base.endsWith(".lock")) return "lockfile";
  if (GENERATED.some((pattern) => pattern.test(path))) return "generated";
  if (VENDOR.some((pattern) => pattern.test(path))) return "vendor";
  if (binary) return "binary";
  if (ignore.some((pattern) => matchesGlob(path, pattern))) return "ignored";
  return undefined;
}

/** `.env` and `.env.*` (case-insensitive) are secret-bearing by convention. */
function isEnvFile(base: string): boolean {
  const lower = base.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.");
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
