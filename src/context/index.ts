import { posix } from "node:path";
import type { ShadowConfig } from "../config.ts";
import {
  grepRepo,
  listRepoFiles,
  readRepoFile,
  skipReasonFor,
  type DiffFile,
  type GrepMatch,
} from "../git.ts";

/**
 * Bounded, read-only repository context for the review prompt (P1, #21).
 *
 * The diff cannot show a caller in another file, so this module collects:
 *   1. local modules imported by changed files;
 *   2. callers of the exported symbols those files define (`git grep -n`);
 *   3. the nearest test file for each changed source file.
 *
 * Hard caps: 20 files, 400 lines, plus `budget.contextTokens`. Lockfiles,
 * generated, vendor and binary files are skipped by the same classifier the
 * diff uses. Git is reached only through `src/git.ts` (single-writer rule);
 * `readRepoFile` refuses any path that resolves outside the working directory.
 */

export type ContextReason = "import" | "caller" | "test";

export interface ContextExcerpt {
  /** Repo-relative path. */
  path: string;
  reason: ContextReason;
  /** Why this file was collected, rendered next to the header. */
  detail: string;
  /** 1-based inclusive line range of `content` in the working-tree file. */
  start: number;
  end: number;
  content: string;
}

export interface RepoContext {
  excerpts: ContextExcerpt[];
  /** Total lines across excerpts, after the caps. */
  lines: number;
  /** Rough token estimate for the rendered excerpts (chars / 4). */
  estimatedTokens: number;
  latencyMs: number;
  /** `git grep` calls made; bounded by MAX_GREP_CALLS across all files. */
  greps: number;
  /** Candidates skipped because an excerpt would exceed the token budget. */
  dropped: string[];
  /** Set when retrieval failed; the review continues without context. */
  error?: string;
}

export interface BuildContextInput {
  cwd: string;
  files: readonly DiffFile[];
  config: ShadowConfig;
}

/** Hard caps from issue #21; the token cap is `budget.contextTokens`. */
export const MAX_CONTEXT_FILES = 20;
export const MAX_CONTEXT_LINES = 400;
/** No single excerpt may dominate the line budget. */
const MAX_EXCERPT_LINES = 120;
const CALLER_WINDOW = 12;
const MAX_SYMBOLS_PER_FILE = 20;
const MAX_IMPORTS_PER_FILE = 12;
const MAX_GREP_MATCHES = 200;
/** Aggregate git-grep budget across all changed files, so cost stays bounded. */
export const MAX_GREP_CALLS = 40;

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py"];
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py)$/;
const IMPORT_PATTERNS = [
  /\bfrom\s+["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\bimport\s+["']([^"']+)["']/g,
];
const EXPORT_PATTERNS = [
  /\bexport\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/g,
  /\bexport\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g,
  /\bexport\s+class\s+([A-Za-z_$][\w$]*)/g,
];
const EXPORT_LIST = /\bexport\s*\{([^}]*)\}/g;
const KEYWORDS = new Set([
  "default",
  "from",
  "import",
  "export",
  "const",
  "let",
  "var",
  "function",
  "class",
  "interface",
  "type",
]);

interface Candidate {
  path: string;
  reason: ContextReason;
  detail: string;
  /** 1-based lines to centre a caller excerpt on; empty means "top of file". */
  focusLines: number[];
}

/**
 * Build the context set. Never throws: retrieval is best effort, and a review
 * must still run when a grep or a read fails.
 */
export function buildContext(input: BuildContextInput): RepoContext {
  const started = performance.now();
  const empty = (): RepoContext => ({
    excerpts: [],
    lines: 0,
    estimatedTokens: 0,
    latencyMs: Math.round(performance.now() - started),
    greps: 0,
    dropped: [],
  });

  try {
    const changed = new Set(input.files.map((file) => file.path));
    const repoFiles = listRepoFiles(input.cwd);
    const ignore = input.config.review.ignore;
    const { candidates, greps } = collectCandidates({
      cwd: input.cwd,
      files: input.files,
      changed,
      repoFiles,
      ignore,
    });

    const excerpts: ContextExcerpt[] = [];
    const dropped: string[] = [];
    let lines = 0;
    let estimatedTokens = 0;
    const maxTokens = Math.max(0, input.config.budget.contextTokens);
    const seen = new Set(changed);

    for (const candidate of candidates) {
      if (excerpts.length >= MAX_CONTEXT_FILES || lines >= MAX_CONTEXT_LINES) break;
      if (seen.has(candidate.path)) continue;
      seen.add(candidate.path);
      if (skipReasonFor(candidate.path, { ignore }) !== undefined) continue;
      if (candidate.reason !== "import" && !CODE_FILE.test(candidate.path)) continue;

      const file = readRepoFile(input.cwd, candidate.path);
      if (file === undefined) continue;

      const remainingLines = Math.min(MAX_EXCERPT_LINES, MAX_CONTEXT_LINES - lines);
      if (remainingLines <= 0) break;
      const excerpt = excerptFor(file, candidate, remainingLines);
      if (excerpt === undefined) continue;

      const cost = estimateTokens(excerpt.content) + 8;
      // Skip an excerpt that would blow the token budget; a later, smaller
      // candidate may still fit (the list is priority-ordered, not size-ordered).
      if (estimatedTokens + cost > maxTokens) {
        dropped.push(candidate.path);
        continue;
      }

      excerpts.push(excerpt);
      lines += excerpt.end - excerpt.start + 1;
      estimatedTokens += cost;
    }

    return {
      excerpts,
      lines,
      estimatedTokens,
      latencyMs: Math.round(performance.now() - started),
      greps,
      dropped,
    };
  } catch (error) {
    return {
      ...empty(),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function collectCandidates(input: {
  cwd: string;
  files: readonly DiffFile[];
  changed: ReadonlySet<string>;
  repoFiles: readonly string[];
  ignore: readonly string[];
}): { candidates: Candidate[]; greps: number } {
  const imports: Candidate[] = [];
  const callers: Candidate[] = [];
  const tests: Candidate[] = [];
  let greps = 0;

  for (const file of input.files) {
    if (file.status === "deleted" || file.content === "") continue;

    for (const spec of importSpecifiers(file.content).slice(0, MAX_IMPORTS_PER_FILE)) {
      const resolved = resolveLocalImport(file.path, spec, input.repoFiles);
      if (resolved === undefined || input.changed.has(resolved)) continue;
      imports.push({
        path: resolved,
        reason: "import",
        detail: `imported by ${file.path}`,
        focusLines: [],
      });
    }

    for (const symbol of exportedSymbols(file.content).slice(0, MAX_SYMBOLS_PER_FILE)) {
      if (greps >= MAX_GREP_CALLS) break;
      greps += 1;
      const matches = grepRepo(input.cwd, symbol, {
        fixed: true,
        word: true,
        maxMatches: MAX_GREP_MATCHES,
      });
      const byPath = new Map<string, GrepMatch[]>();
      for (const match of matches) {
        if (input.changed.has(match.path) || match.path === file.path) continue;
        const list = byPath.get(match.path) ?? [];
        list.push(match);
        byPath.set(match.path, list);
      }
      for (const [path, found] of byPath) {
        callers.push({
          path,
          reason: "caller",
          detail: `calls ${symbol} from ${file.path}`,
          focusLines: found.map((match) => match.line).slice(0, 3),
        });
      }
    }

    const nearest = nearestTest(file.path, input.repoFiles, input.changed);
    if (nearest !== undefined) {
      tests.push({
        path: nearest,
        reason: "test",
        detail: `test for ${file.path}`,
        focusLines: [],
      });
    }
  }

  // A test file that also matches a caller grep keeps the more specific reason.
  return { candidates: [...dedupe(imports), ...dedupe(tests), ...dedupe(callers)], greps };
}

/** One candidate per path, keeping the highest-priority reason. */
function dedupe(candidates: readonly Candidate[]): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    out.push(candidate);
  }
  return out;
}

function importSpecifiers(content: string): string[] {
  const specs: string[] = [];
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const spec = match[1]?.trim();
      if (spec !== undefined && spec !== "") specs.push(spec);
    }
  }
  return specs;
}

function exportedSymbols(content: string): string[] {
  const symbols = new Set<string>();
  for (const pattern of EXPORT_PATTERNS) {
    for (const match of content.matchAll(pattern)) {
      const name = match[1];
      if (name !== undefined && !KEYWORDS.has(name)) symbols.add(name);
    }
  }
  for (const match of content.matchAll(EXPORT_LIST)) {
    for (const entry of (match[1] ?? "").split(",")) {
      const name = entry
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name !== undefined && name !== "" && !KEYWORDS.has(name) && /^[A-Za-z_$][\w$]*$/.test(name)) {
        symbols.add(name);
      }
    }
  }
  return [...symbols];
}

/** Resolve a relative import to a file that exists in the repo listing. */
function resolveLocalImport(
  fromPath: string,
  spec: string,
  repoFiles: readonly string[],
): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  if (spec.includes("\u0000")) return undefined;

  const normalised = posix.normalize(posix.join(posix.dirname(fromPath), spec));
  if (normalised.startsWith("..") || normalised === "." || normalised === "") return undefined;

  const known = new Set(repoFiles);
  const withoutExtension = normalised.replace(/\.(?:[cm]?[jt]sx?|py)$/, "");
  const candidates = [
    normalised,
    ...SOURCE_EXTENSIONS.map((extension) => `${withoutExtension}${extension}`),
    ...SOURCE_EXTENSIONS.map((extension) => `${normalised}/index${extension}`),
    `${normalised}/__init__.py`,
  ];
  for (const candidate of candidates) {
    if (known.has(candidate)) return candidate;
  }
  return undefined;
}

/** Best-effort nearest test file, by basename stem and path distance. */
function nearestTest(
  sourcePath: string,
  repoFiles: readonly string[],
  changed: ReadonlySet<string>,
): string | undefined {
  if (!CODE_FILE.test(sourcePath) || isTestPath(sourcePath)) return undefined;

  const extension = posix.extname(sourcePath);
  const stem = posix.basename(sourcePath, extension);
  const stems = new Set([stem]);
  const prefix = stem.split("-")[0];
  if (prefix !== undefined && prefix.length >= 3 && prefix !== stem) stems.add(prefix);

  const ranked: Array<{ path: string; rank: number }> = [];
  for (const candidate of repoFiles) {
    if (changed.has(candidate)) continue;
    const base = posix.basename(candidate);
    for (const wanted of stems) {
      const isMatch =
        base === `${wanted}.test${extension}` ||
        base === `${wanted}.spec${extension}` ||
        base === `test_${wanted}.py` ||
        base === `${wanted}_test.py` ||
        (extension !== ".py" &&
          (base === `${wanted}.test.ts` ||
            base === `${wanted}.test.tsx` ||
            base === `${wanted}.test.js` ||
            base === `${wanted}.test.jsx`));
      if (!isMatch) continue;
      ranked.push({ path: candidate, rank: testRank(sourcePath, candidate) });
      break;
    }
  }

  ranked.sort((left, right) =>
    left.rank === right.rank ? left.path.localeCompare(right.path) : left.rank - right.rank,
  );
  return ranked[0]?.path;
}

function testRank(sourcePath: string, testPath: string): number {
  if (posix.dirname(sourcePath) === posix.dirname(testPath)) return 0;
  if (/(?:^|\/)(?:tests?|__tests__)\//.test(testPath)) return 1;
  return 2;
}

function isTestPath(path: string): boolean {
  return /\.(?:test|spec)\.[^.]+$/.test(path) || /(?:^|\/)(?:tests?|__tests__)\//.test(path);
}

function excerptFor(file: { content: string }, candidate: Candidate, maxLines: number): ContextExcerpt | undefined {
  const all = file.content === "" ? [] : file.content.replace(/\n$/, "").split("\n");
  if (all.length === 0) return undefined;

  let start = 1;
  let end = Math.min(all.length, maxLines);
  const focus = candidate.focusLines[0];
  if (candidate.reason === "caller" && focus !== undefined) {
    start = Math.max(1, focus - CALLER_WINDOW);
    end = Math.min(all.length, focus + CALLER_WINDOW);
    if (end - start + 1 > maxLines) end = start + maxLines - 1;
    if (end < focus) {
      start = Math.max(1, focus - maxLines + 1);
      end = Math.min(all.length, focus);
    }
  }
  if (end < start) return undefined;

  return {
    path: candidate.path,
    reason: candidate.reason,
    detail: candidate.detail,
    start,
    end,
    content: all.slice(start - 1, end).join("\n"),
  };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
