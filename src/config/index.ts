import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Config layering (D25): repo `.review.yml` over user
 * `~/.config/shadow/config.yml`, deep-merged, repo wins.
 *
 * YAML is parsed with Bun's built-in parser so this module stays dependency-free.
 */

export type ConfigSource = "default" | "repo" | "user";
export type ToolSetting = "auto" | "on" | "off";
/** Test execution is evidence, not a lint pass: it is either off or auto-detected. */
export type TestSetting = "auto" | "off";
/** Repo-context retrieval is opt-in until the eval proves it (P1, #21). */
export type ContextSetting = "off" | "auto";
export type RuleSetting = "on" | "off";
/**
 * P2: a verifier pass refutes candidate findings with one extra model call.
 * `off` is the default because it doubles the request budget (D5).
 */
export type VerifySetting = "off" | "candidates";

/**
 * One explicit dismissal in `.review.yml` (P5, #25; D21 policy list).
 * A finding matching `path` (and `rule` when given) is suppressed while the
 * file's content at `path` is unchanged since `sha`. Without `sha` the entry is
 * permanent until removed. There is no hidden state: the config plus git is the
 * whole store, so D11 stays stateless.
 */
export interface FeedbackEntry {
  /** Exact rule id; when omitted the entry covers every rule on the path. */
  rule?: string;
  /** Repo-relative path, POSIX separators. Matched exactly. */
  path: string;
  /** Shown to the model; must say why the finding is dismissed. */
  reason: string;
  /** Commit the path was accepted at; absent means permanent. */
  sha?: string;
}

export interface ShadowConfig {
  version: 1;
  model: string;
  /** Explicit dismissals; see `FeedbackEntry`. */
  feedback: FeedbackEntry[];
  review: {
    skipDrafts: boolean;
    instructions: string;
    ignore: string[];
    /** Review tracked `.env`/`.env.*` files; off by default (secrets stay off-prompt). */
    allowEnv: boolean;
    rules: Record<string, RuleSetting>;
    paths: Record<string, { instructions: string }>;
    /** `auto` attaches bounded read-only repo context to the prompt. */
    context: ContextSetting;
    /** P2 (#22): verify candidate findings with one extra model call. */
    verify: VerifySetting;
  };
  tools: {
    eslint: ToolSetting;
    biome: ToolSetting;
    ruff: ToolSetting;
    mypy: ToolSetting;
    semgrep: ToolSetting;
    gitleaks: ToolSetting;
    /** Run the repository's test command and feed the result to the prompt. */
    tests: TestSetting;
    /** Explicit test command; defaults to `bun test` / `pytest -q` by manifest. */
    testCommand?: string;
    osv: ToolSetting;
  };
  budget: {
    maxRequestsPerHour: number;
    maxInlineComments: number;
    /** Token cap for the `<repo_context>` block; files/lines have fixed caps. */
    contextTokens: number;
  };
}

export interface ConfigFileInfo {
  path: string;
  found: boolean;
}

export interface LoadedConfig {
  config: ShadowConfig;
  /** Keyed by `path.join("\u0000")`; see `sourceOf`. */
  sources: ReadonlyMap<string, ConfigSource>;
  files: { repo: ConfigFileInfo; user: ConfigFileInfo };
}

export interface LoadConfigOptions {
  cwd?: string;
  home?: string;
  /**
   * Explicit repo-layer `.review.yml` content (e.g. read from a git revision
   * by the GitHub action). When present the working-tree file is not read;
   * `content: undefined` means that revision has no `.review.yml`.
   */
  repoConfig?: RepoConfigOverride;
}

export interface RepoConfigOverride {
  /** Label used in validation errors and `files.repo.path`. */
  path: string;
  content: string | undefined;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type PlainObject = Record<string, unknown>;
type Leaf = { path: string[]; value: unknown };

const TOP_LEVEL_KEYS = ["version", "model", "feedback", "review", "tools", "budget"] as const;
const FEEDBACK_KEYS = ["rule", "path", "reason", "sha"] as const;
const REVIEW_KEYS = [
  "skipDrafts",
  "instructions",
  "ignore",
  "allowEnv",
  "rules",
  "paths",
  "context",
  "verify",
] as const;
const TOOL_KEYS = ["eslint", "biome", "ruff", "mypy", "semgrep", "gitleaks", "tests", "osv"] as const;
const TOOL_KEYS_WITH_COMMAND = [...TOOL_KEYS, "testCommand"] as const;
const BUDGET_KEYS = ["maxRequestsPerHour", "maxInlineComments", "contextTokens"] as const;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** The prompt input cap in `src/prompt/index.ts`; a context budget above it is dead weight. */
const MAX_CONTEXT_TOKENS = 150_000;
/** A recorded sha is compared with the working tree: 7 to 40 hex characters. */
const SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

const DEFAULT_CONFIG: ShadowConfig = {
  version: 1,
  model: "deepseek-v4.1-flash",
  feedback: [],
  review: {
    skipDrafts: true,
    instructions: "",
    ignore: [],
    // Secret-bearing files stay out of the prompt unless explicitly allowed.
    allowEnv: false,
    rules: {},
    paths: {},
    // Off by default until the eval shows a gain (issue #21, P1).
    context: "off",
    // D5: off by default; `candidates` adds a second model call per review.
    verify: "off",
  },
  tools: {
    eslint: "auto",
    biome: "auto",
    ruff: "auto",
    mypy: "auto",
    semgrep: "on",
    gitleaks: "on",
    // Local runs stay fast and side-effect free; a repo opts in with tools.tests: auto.
    tests: "off",
    osv: "auto",
  },
  budget: {
    maxRequestsPerHour: 40,
    // PLAN §6/M5: inline noise budget; the posting layer clamps it to 20.
    maxInlineComments: 5,
    // ~15k tokens of read-only repo context, the P1 default.
    contextTokens: 15_000,
  },
};

const BUN_YAML = (Bun as unknown as { YAML?: { parse(text: string): unknown } }).YAML;

interface ParsedFile {
  found: boolean;
  value: unknown;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const cwd = options.cwd ?? process.cwd();
  const home = options.home ?? (process.env.HOME || homedir());
  const repoPath = options.repoConfig?.path ?? join(cwd, ".review.yml");
  const userPath = join(home, ".config", "shadow", "config.yml");

  const repoFile =
    options.repoConfig === undefined
      ? readConfigFile(repoPath)
      : parseConfigText(options.repoConfig.content, repoPath);
  const userFile = readConfigFile(userPath);
  const repoValues = validateConfig(repoFile.value, repoPath);
  const userValues = validateConfig(userFile.value, userPath);

  const config = structuredClone(DEFAULT_CONFIG);
  const sources = new Map<string, ConfigSource>();

  for (const leaf of leaves(DEFAULT_CONFIG)) {
    assign(config as unknown as PlainObject, leaf.path, leaf.value);
    sources.set(pathKey(leaf.path), "default");
  }

  const layers = [
    ["user", userValues],
    ["repo", repoValues],
  ] as const;
  for (const [source, values] of layers) {
    for (const leaf of leaves(values)) {
      assign(config as unknown as PlainObject, leaf.path, leaf.value);
      sources.set(pathKey(leaf.path), source);
    }
  }

  return {
    config,
    sources,
    files: {
      repo: { path: repoPath, found: repoFile.found },
      user: { path: userPath, found: userFile.found },
    },
  };
}

export function sourceOf(
  loaded: LoadedConfig,
  path: readonly string[],
): ConfigSource | undefined {
  return loaded.sources.get(pathKey(path));
}

/** Human/CLI rendering for `shadow config check`. */
export function formatConfigCheck(loaded: LoadedConfig): string {
  const { repo, user } = loaded.files;
  const feedback = loaded.config.feedback;
  const header = [
    `repo config: ${repo.path} (${repo.found ? "found" : "missing"})`,
    `user config: ${user.path} (${user.found ? "found" : "missing"})`,
    `feedback entries: ${feedback.length}`,
  ].join("\n");

  const resolved = JSON.stringify(loaded.config, null, 2);
  const sourceLines = [...loaded.sources.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, source]) => {
      const path = key.split("\u0000");
      const value = valueAtPath(loaded.config as unknown as PlainObject, path);
      return `  ${path.join(".")} = ${formatValue(value)} (${source})`;
    });

  return `${header}\n\nresolved:\n${resolved}\n\nsources:\n${sourceLines.join("\n")}`;
}

function readConfigFile(path: string): ParsedFile {
  if (!existsSync(path)) return { found: false, value: undefined };

  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read ${path}: ${errorMessage(error)}`);
  }
  return parseConfigText(text, path);
}

function parseConfigText(text: string | undefined, path: string): ParsedFile {
  if (text === undefined) return { found: false, value: undefined };
  if (!BUN_YAML) {
    throw new ConfigError("Bun.YAML is unavailable; shadow requires Bun >= 1.3.0");
  }

  try {
    return { found: true, value: BUN_YAML.parse(text) ?? undefined };
  } catch (error) {
    throw new ConfigError(`invalid YAML in ${path}: ${errorMessage(error)}`);
  }
}

function validateConfig(raw: unknown, file: string): PlainObject {
  if (raw === undefined || raw === null) return {};
  if (!isPlainObject(raw)) {
    throw new ConfigError(`config root must be a mapping in ${file}`);
  }

  for (const key of Object.keys(raw)) {
    if (!(TOP_LEVEL_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`unknown key "${key}" in ${file}`);
    }
  }

  const out: PlainObject = {};

  if ("version" in raw) {
    if (raw.version !== 1) {
      throw new ConfigError(`version must be 1 in ${file} (got ${formatValue(raw.version)})`);
    }
    out.version = 1;
  }

  if ("model" in raw) {
    if (typeof raw.model !== "string") {
      throw new ConfigError(`model must be a string in ${file}`);
    }
    const model = raw.model.trim();
    if (model === "") {
      throw new ConfigError(`model must be a non-empty string in ${file}`);
    }
    out.model = model;
  }

  if ("review" in raw) out.review = validateReview(raw.review, file);
  if ("feedback" in raw) out.feedback = validateFeedback(raw.feedback, file);
  if ("tools" in raw) out.tools = validateTools(raw.tools, file);
  if ("budget" in raw) out.budget = validateBudget(raw.budget, file);

  return out;
}

function validateReview(raw: unknown, file: string): PlainObject {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`review must be a mapping in ${file}`);
  }
  assertKnownKeys(raw, REVIEW_KEYS, "review", file);

  const out: PlainObject = {};

  if ("skipDrafts" in raw) {
    if (typeof raw.skipDrafts !== "boolean") {
      throw new ConfigError(`review.skipDrafts must be a boolean in ${file}`);
    }
    out.skipDrafts = raw.skipDrafts;
  }

  if ("instructions" in raw) {
    if (typeof raw.instructions !== "string") {
      throw new ConfigError(`review.instructions must be a string in ${file}`);
    }
    out.instructions = raw.instructions;
  }

  if ("ignore" in raw) {
    const ignore = raw.ignore;
    if (!Array.isArray(ignore) || !ignore.every((item) => typeof item === "string")) {
      throw new ConfigError(`review.ignore must be an array of strings in ${file}`);
    }
    out.ignore = [...ignore];
  }

  if ("allowEnv" in raw) {
    if (typeof raw.allowEnv !== "boolean") {
      throw new ConfigError(`review.allowEnv must be a boolean in ${file}`);
    }
    out.allowEnv = raw.allowEnv;
  }

  if ("rules" in raw) out.rules = validateRules(raw.rules, file);
  if ("paths" in raw) out.paths = validatePaths(raw.paths, file);

  if ("context" in raw) {
    if (raw.context !== "auto" && raw.context !== "off") {
      throw new ConfigError(`review.context must be off or auto in ${file}`);
    }
    out.context = raw.context;
  }

  if ("verify" in raw) {
    if (raw.verify === "off") {
      out.verify = "off";
    } else if (raw.verify === "candidates") {
      out.verify = "candidates";
    } else {
      throw new ConfigError(`review.verify must be off or candidates in ${file}`);
    }
  }

  return out;
}

function validateFeedback(raw: unknown, file: string): FeedbackEntry[] {
  if (!Array.isArray(raw)) {
    throw new ConfigError(`feedback must be a list of entries in ${file}`);
  }

  const entries: FeedbackEntry[] = [];
  raw.forEach((value, index) => {
    const prefix = `feedback[${index}]`;
    if (!isPlainObject(value)) {
      throw new ConfigError(`${prefix} must be a mapping in ${file}`);
    }
    assertKnownKeys(value, FEEDBACK_KEYS, prefix, file);

    const path = value.path;
    if (typeof path !== "string" || path.trim() === "") {
      throw new ConfigError(`${prefix}.path must be a non-empty string in ${file}`);
    }

    const reason = value.reason;
    if (typeof reason !== "string" || reason.trim() === "") {
      throw new ConfigError(`${prefix}.reason must be a non-empty string in ${file}`);
    }

    const entry: FeedbackEntry = { path: path.trim(), reason: reason.trim() };

    if ("rule" in value) {
      const rule = value.rule;
      if (typeof rule !== "string" || rule.trim() === "") {
        throw new ConfigError(`${prefix}.rule must be a non-empty string in ${file}`);
      }
      entry.rule = rule.trim();
    }

    if ("sha" in value) {
      const sha = value.sha;
      if (typeof sha !== "string" || !SHA_PATTERN.test(sha.trim())) {
        throw new ConfigError(`${prefix}.sha must be 7 to 40 hexadecimal characters in ${file}`);
      }
      entry.sha = sha.trim().toLowerCase();
    }

    entries.push(entry);
  });

  return entries;
}

function validateRules(raw: unknown, file: string): PlainObject {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`review.rules must be a mapping in ${file}`);
  }

  const out: PlainObject = {};
  for (const [rule, value] of Object.entries(raw)) {
    assertSafeKey(rule, `review.rules.${rule}`, file);
    if (rule === "") {
      throw new ConfigError(`review.rules keys must be non-empty in ${file}`);
    }
    if (value === true || value === "on") {
      out[rule] = "on";
    } else if (value === false || value === "off") {
      out[rule] = "off";
    } else {
      throw new ConfigError(`review.rules.${rule} must be on or off in ${file}`);
    }
  }
  return out;
}

function validatePaths(raw: unknown, file: string): PlainObject {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`review.paths must be a mapping in ${file}`);
  }

  const out: PlainObject = {};
  for (const [glob, value] of Object.entries(raw)) {
    assertSafeKey(glob, `review.paths.${glob}`, file);
    if (glob === "") {
      throw new ConfigError(`review.paths keys must be non-empty in ${file}`);
    }
    if (!isPlainObject(value)) {
      throw new ConfigError(`review.paths.${glob} must be a mapping in ${file}`);
    }
    assertKnownKeys(value, ["instructions"], `review.paths.${glob}`, file);
    if (typeof value.instructions !== "string") {
      throw new ConfigError(`review.paths.${glob}.instructions must be a string in ${file}`);
    }
    out[glob] = { instructions: value.instructions };
  }
  return out;
}

function validateTools(raw: unknown, file: string): PlainObject {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`tools must be a mapping in ${file}`);
  }
  assertKnownKeys(raw, TOOL_KEYS_WITH_COMMAND, "tools", file);

  const out: PlainObject = {};
  for (const key of TOOL_KEYS) {
    if (!(key in raw)) continue;
    const value = raw[key];
    if (key === "tests") {
      if (value === false || value === "off") out[key] = "off";
      else if (value === true || value === "auto") out[key] = "auto";
      else {
        throw new ConfigError(`tools.tests must be auto or off in ${file}`);
      }
      continue;
    }
    if (value === true || value === "on") out[key] = "on";
    else if (value === false || value === "off") out[key] = "off";
    else if (value === "auto") out[key] = "auto";
    else {
      throw new ConfigError(`tools.${key} must be auto, on, off, true or false in ${file}`);
    }
  }
  if ("testCommand" in raw) {
    if (typeof raw.testCommand !== "string" || raw.testCommand.trim() === "") {
      throw new ConfigError(`tools.testCommand must be a non-empty string in ${file}`);
    }
    out.testCommand = raw.testCommand.trim();
  }
  return out;
}

function validateBudget(raw: unknown, file: string): PlainObject {
  if (!isPlainObject(raw)) {
    throw new ConfigError(`budget must be a mapping in ${file}`);
  }
  assertKnownKeys(raw, BUDGET_KEYS, "budget", file);

  const out: PlainObject = {};

  if ("maxRequestsPerHour" in raw) {
    const value = raw.maxRequestsPerHour;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new ConfigError(`budget.maxRequestsPerHour must be a number in ${file}`);
    }
    if (value < 1) {
      throw new ConfigError(`budget.maxRequestsPerHour must be at least 1 in ${file}`);
    }
    out.maxRequestsPerHour = value;
  }

  if ("maxInlineComments" in raw) {
    const value = raw.maxInlineComments;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new ConfigError(`budget.maxInlineComments must be a number in ${file}`);
    }
    if (value < 0) {
      throw new ConfigError(`budget.maxInlineComments must be zero or more in ${file}`);
    }
    out.maxInlineComments = value;
  }

  if ("contextTokens" in raw) {
    const value = raw.contextTokens;
    if (typeof value !== "number" || !Number.isInteger(value)) {
      throw new ConfigError(`budget.contextTokens must be a number in ${file}`);
    }
    if (value < 1) {
      throw new ConfigError(`budget.contextTokens must be at least 1 in ${file}`);
    }
    if (value > MAX_CONTEXT_TOKENS) {
      throw new ConfigError(`budget.contextTokens must be at most ${MAX_CONTEXT_TOKENS} in ${file}`);
    }
    out.contextTokens = value;
  }

  return out;
}

function assertKnownKeys(
  raw: PlainObject,
  allowed: readonly string[],
  prefix: string,
  file: string,
): void {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new ConfigError(`unknown key "${prefix}.${key}" in ${file}`);
    }
  }
}

function assertSafeKey(key: string, path: string, file: string): void {
  if (UNSAFE_KEYS.has(key)) {
    throw new ConfigError(`unsafe key "${path}" in ${file}`);
  }
}

function isPlainObject(value: unknown): value is PlainObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function leaves(value: unknown, prefix: string[] = [], out: Leaf[] = []): Leaf[] {
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return out;
    for (const [key, child] of entries) leaves(child, [...prefix, key], out);
    return out;
  }
  out.push({ path: [...prefix], value });
  return out;
}

function assign(root: PlainObject, path: readonly string[], value: unknown): void {
  let node = root;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index];
    if (key === undefined) return;
    const current = node[key];
    if (isPlainObject(current)) {
      node = current;
    } else {
      const next: PlainObject = {};
      node[key] = next;
      node = next;
    }
  }

  const last = path[path.length - 1];
  if (last !== undefined) node[last] = value;
}

function valueAtPath(root: PlainObject, path: readonly string[]): unknown {
  let node: unknown = root;
  for (const key of path) {
    if (!isPlainObject(node)) return undefined;
    node = node[key];
  }
  return node;
}

function pathKey(path: readonly string[]): string {
  return path.join("\u0000");
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value) || isPlainObject(value)) return JSON.stringify(value);
  return String(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
