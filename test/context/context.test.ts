import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { MAX_GREP_CALLS, buildContext } from "../../src/context.ts";
import { loadConfig } from "../../src/config.ts";
import { grepRepo, listRepoFiles, readDiff, readRepoFile } from "../../src/git.ts";
import { reviewLocal } from "../../src/review.ts";
import type { ModelClient } from "../../src/model.ts";

/**
 * P1 fixtures. Each test materialises a throwaway git repo: `base` is committed
 * on `main` with `origin/main`, then `head` is overlaid as a working-tree
 * change, exactly like a local review.
 */

const scratchDirs: string[] = [];

interface TempRepo {
  root: string;
  home: string;
  cleanup: () => void;
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function repo(base: Readonly<Record<string, string>>, reviewYml = ""): TempRepo {
  const root = mkdtempSync(join(tmpdir(), "shadow-context-repo-"));
  const home = mkdtempSync(join(tmpdir(), "shadow-context-home-"));
  scratchDirs.push(root, home);

  writeFiles(root, base);
  if (reviewYml !== "") writeFileSync(join(root, ".review.yml"), reviewYml);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "shadow context"]);
  git(root, ["config", "user.email", "context@shadow.local"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "base"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);

  return {
    root,
    home,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function overlay(env: TempRepo, files: Readonly<Record<string, string>>): void {
  writeFiles(env.root, files);
}

function configFor(env: TempRepo): ReturnType<typeof loadConfig>["config"] {
  return loadConfig({ cwd: env.root, home: env.home }).config;
}

function workingDiff(env: TempRepo, config: ReturnType<typeof loadConfig>["config"]) {
  return readDiff({ cwd: env.root, ignore: config.review.ignore });
}

function scriptedModel(script: (prompt: string) => object): {
  client: ModelClient;
  prompts: string[];
} {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      async complete(request) {
        prompts.push(request.user);
        return {
          content: JSON.stringify(script(request.user)),
          usage: { inputTokens: 1_000, outputTokens: 200 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        };
      },
    },
  };
}

const cleanReview = {
  summary: { oneLine: "No findings." },
  walkthrough: { files: [], diagram: "", risks: [], assessment: [] },
  findings: [],
};

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("buildContext", () => {
  test("collects a local module imported by a changed file", () => {
    const env = repo(
      { "src/lib.ts": "export function helper(): number {\n  return 1;\n}\n" },
      "review:\n  context: auto\n",
    );
    overlay(env, {
      "src/feature.ts": 'import { helper } from "./lib";\n\nexport const value = helper();\n',
    });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });

    const imported = context.excerpts.find((excerpt) => excerpt.path === "src/lib.ts");
    expect(imported).toBeDefined();
    expect(imported?.reason).toBe("import");
    expect(imported?.detail).toBe("imported by src/feature.ts");
    expect(imported?.content).toContain("export function helper()");
    expect(imported?.start).toBe(1);
    expect(context.lines).toBeGreaterThan(0);
    expect(context.estimatedTokens).toBeGreaterThan(0);
  });

  test("collects a caller of a changed exported symbol and centres the excerpt on the call", () => {
    const base = {
      "src/pricing.ts": [
        "export interface Item { price: number }",
        "",
        "export function total(items: Item[]): number {",
        "  return items.reduce((sum, item) => sum + item.price, 0);",
        "}",
        "",
      ].join("\n"),
      "src/receipt.ts": [
        'import { total } from "./pricing";',
        "",
        "export function receipt(items: { price: number }[]): string {",
        "  const dollars = total(items);",
        "  return `$${dollars.toFixed(2)}`;",
        "}",
        "",
      ].join("\n"),
    };
    const env = repo(base, "review:\n  context: auto\n");
    overlay(env, {
      "src/pricing.ts": base["src/pricing.ts"]?.replace("item.price", "item.price * 100") ??
        "",
    });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });

    const caller = context.excerpts.find((excerpt) => excerpt.path === "src/receipt.ts");
    expect(caller).toBeDefined();
    expect(caller?.reason).toBe("caller");
    expect(caller?.detail).toBe("calls total from src/pricing.ts");
    expect(caller?.content).toContain("const dollars = total(items);");
    // The call site is on line 4; the window must include it.
    expect(caller?.start).toBeLessThanOrEqual(4);
    expect(caller?.end).toBeGreaterThanOrEqual(4);
  });

  test("collects the nearest test file for a changed source file", () => {
    const env = repo(
      {
        "src/math.ts": "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
        "test/math.test.ts": [
          'import { add } from "../src/math";',
          'import { test, expect } from "bun:test";',
          "",
          'test("add", () => expect(add(1, 2)).toBe(3));',
          "",
        ].join("\n"),
      },
      "review:\n  context: auto\n",
    );
    overlay(env, {
      "src/math.ts": "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
    });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });

    const testFile = context.excerpts.find((excerpt) => excerpt.path === "test/math.test.ts");
    expect(testFile).toBeDefined();
    expect(testFile?.reason).toBe("test");
    expect(testFile?.detail).toBe("test for src/math.ts");
  });

  test("respects the file and line caps and the token budget", () => {
    const base: Record<string, string> = {};
    const imports: string[] = [];
    for (let index = 0; index < 25; index += 1) {
      base[`src/mod-${index}.ts`] = `export const value${index} = ${index};\n`;
      imports.push(`import { value${index} } from "./mod-${index}";`);
    }
    const env = repo(base, "review:\n  context: auto\n");
    overlay(env, { "src/fan.ts": `${imports.join("\n")}\n\nexport const all = 1;\n` });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });
    expect(context.excerpts.length).toBeLessThanOrEqual(20);
    expect(context.lines).toBeLessThanOrEqual(400);

    writeFileSync(
      join(env.root, ".review.yml"),
      "review:\n  context: auto\nbudget:\n  contextTokens: 60\n",
    );
    const tight = configFor(env);
    const budgeted = buildContext({
      cwd: env.root,
      files: workingDiff(env, tight).files,
      config: tight,
    });
    expect(budgeted.estimatedTokens).toBeLessThanOrEqual(60);
  });

  test("skips vendor, lockfile and generated callers via the shared classifier", () => {
    const base = {
      "src/pricing.ts": "export function total(): number {\n  return 0;\n}\n",
      "vendor/lib.js": 'import { total } from "../src/pricing";\n\nexport const value = total();\n',
      "dist/bundle.js": 'import { total } from "../src/pricing";\n\nexport const value = total();\n',
    };
    const env = repo(base, "review:\n  context: auto\n");
    overlay(env, {
      "src/pricing.ts": "export function total(): number {\n  return 1;\n}\n",
    });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });

    const paths = context.excerpts.map((excerpt) => excerpt.path);
    expect(paths).not.toContain("vendor/lib.js");
    expect(paths).not.toContain("dist/bundle.js");
  });

  test("skips an oversized excerpt without dropping later small candidates", () => {
    const big = Array.from({ length: 120 }, (_, index) => `export const line${index} = ${index};`).join("\n");
    const env = repo(
      { "src/big.ts": `${big}\n`, "src/small.ts": "export const small = 1;\n" },
      "review:\n  context: auto\nbudget:\n  contextTokens: 60\n",
    );
    overlay(env, {
      "src/main.ts": 'import { line0 } from "./big";\nimport { small } from "./small";\n\nexport const value = small;\n',
    });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });
    const paths = context.excerpts.map((excerpt) => excerpt.path);
    expect(paths).toContain("src/small.ts");
    expect(paths).not.toContain("src/big.ts");
    expect(context.excerpts.length).toBeGreaterThan(0);
    // `dropped` is filled only by the token-budget branch, so this proves the
    // big file was rejected for budget, not by the file or line caps.
    expect(context.dropped).toContain("src/big.ts");
    expect(context.dropped.length).toBeGreaterThan(0);
    expect(context.estimatedTokens).toBeLessThanOrEqual(60);
    expect(context.lines).toBeLessThan(400);
  });

  test("the aggregate git-grep cap bounds work across many files and exports", () => {
    const base: Record<string, string> = {};
    const changed: Record<string, string> = {};
    for (let file = 0; file < 3; file += 1) {
      const exports: string[] = [];
      for (let index = 0; index < 20; index += 1) {
        const symbol = `sym${file}x${index}`;
        exports.push(`export const ${symbol} = ${index};`);
        base[`callers/${symbol}.ts`] =
          `import { ${symbol} } from "../src/many-${file}";\n\nexport const used${index} = ${symbol};\n`;
      }
      changed[`src/many-${file}.ts`] = `${exports.join("\n")}\n`;
    }
    const env = repo(base, "review:\n  context: auto\n");
    overlay(env, changed);

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });
    // 60 exported symbols (3 files x 20) must not spawn 60 greps.
    expect(context.greps).toBe(MAX_GREP_CALLS);
    expect(context.greps).toBeLessThan(60);
  });

  test("reports a retrieval failure instead of throwing", () => {
    const env = repo({ "src/a.ts": "export const a = 1;\n" }, "review:\n  context: auto\n");
    const config = configFor(env);
    const context = buildContext({
      cwd: join(env.root, "missing-directory"),
      files: [],
      config,
    });
    expect(context.excerpts).toEqual([]);
    expect(context.error).toBeDefined();
  });

  test("is empty when the changed file has no import, caller or test", () => {
    const env = repo({ "src/lonely.ts": "export const one = 1;\n" }, "review:\n  context: auto\n");
    overlay(env, { "src/lonely.ts": "export const one = 2;\n" });

    const config = configFor(env);
    const context = buildContext({
      cwd: env.root,
      files: workingDiff(env, config).files,
      config,
    });
    expect(context.excerpts).toEqual([]);
    expect(context.lines).toBe(0);
    expect(context.estimatedTokens).toBe(0);
  });
});

describe("git helpers used by context", () => {
  test("grepRepo returns matches and treats no match as empty", () => {
    const env = repo({ "src/a.ts": "export const marker = 1;\n" });
    expect(grepRepo(env.root, "marker", { fixed: true, word: true })).toEqual([
      { path: "src/a.ts", line: 1, text: "export const marker = 1;" },
    ]);
    expect(grepRepo(env.root, "nothing-here", { fixed: true })).toEqual([]);
  });

  test("listRepoFiles includes untracked files and paths stay repo-relative", () => {
    const env = repo({ "src/a.ts": "export const a = 1;\n" });
    overlay(env, { "src/untracked.ts": "export const b = 2;\n" });
    expect(listRepoFiles(env.root)).toContain("src/untracked.ts");
    expect(listRepoFiles(env.root).every((path) => !path.startsWith("/"))).toBe(true);
  });

  test("readRepoFile refuses traversal outside cwd and escapes through symlinks", () => {
    const env = repo({ "src/a.ts": "export const a = 1;\n" });
    const outside = join(env.root, "..", `${basename(env.root)}-secret.ts`);
    writeFileSync(outside, "secret\n");
    expect(readRepoFile(env.root, "../shadow-context-secret.ts")).toBeUndefined();
    expect(readRepoFile(env.root, outside)).toBeUndefined();

    symlinkSync(outside, join(env.root, "src", "link.ts"));
    expect(readRepoFile(env.root, "src/link.ts")).toBeUndefined();
    rmSync(outside, { force: true });
  });

  test("readRepoFile rejects binary and oversized files", () => {
    const env = repo({ "src/a.ts": "export const a = 1;\n" });
    writeFileSync(join(env.root, "src", "binary.ts"), Uint8Array.from([0, 1, 2, 3]));
    expect(readRepoFile(env.root, "src/binary.ts")).toBeUndefined();
    writeFileSync(join(env.root, "src", "big.ts"), "x".repeat(300 * 1024));
    expect(readRepoFile(env.root, "src/big.ts")).toBeUndefined();
    expect(readRepoFile(env.root, "src/big.ts", { maxBytes: 400 * 1024 })).toBeDefined();
  });
});

describe("pipeline with context: the bug lives only in the caller", () => {
  const base = {
    "src/pricing.ts": [
      "export interface Item { price: number }",
      "",
      "export function total(items: Item[]): number {",
      "  return items.reduce((sum, item) => sum + item.price, 0);",
      "}",
      "",
    ].join("\n"),
    "src/receipt.ts": [
      'import { total } from "./pricing";',
      "",
      "export function receipt(items: { price: number }[]): string {",
      "  const dollars = total(items);",
      "  return `$${dollars.toFixed(2)}`;",
      "}",
      "",
    ].join("\n"),
  };
  // The head returns cents while the unchanged caller still formats dollars.
  const head = base["src/pricing.ts"]?.replace("item.price", "item.price * 100") ?? "";

  test("a diff-only prompt cannot see the caller; a context prompt can", async () => {
    const finding = {
      rule: "logic/units",
      severity: "major",
      category: "bug",
      path: "src/pricing.ts",
      line: 4,
      side: "RIGHT",
      title: "total() now returns cents but the caller formats dollars",
      body: "receipt() at src/receipt.ts:4 treats the result as dollars.",
      evidence: "model: cross-file read of src/receipt.ts:4",
      confidence: "high",
    };

    const offEnv = repo(base);
    overlay(offEnv, { "src/pricing.ts": head });
    const offConfig = configFor(offEnv);
    const offModel = scriptedModel((prompt) =>
      prompt.includes("src/receipt.ts") ? { ...cleanReview, findings: [finding] } : cleanReview,
    );
    const off = await reviewLocal({
      cwd: offEnv.root,
      config: offConfig,
      modelClient: offModel.client,
      format: "json",
      toolPaths: {},
    });

    expect(off.report.context).toBeUndefined();
    expect(off.report.findings).toEqual([]);
    expect(offModel.prompts[0]).not.toContain("<repo_context>");

    const onEnv = repo(base, "review:\n  context: auto\n");
    overlay(onEnv, { "src/pricing.ts": head });
    const onConfig = configFor(onEnv);
    const onModel = scriptedModel((prompt) =>
      prompt.includes("src/receipt.ts") ? { ...cleanReview, findings: [finding] } : cleanReview,
    );
    const on = await reviewLocal({
      cwd: onEnv.root,
      config: onConfig,
      modelClient: onModel.client,
      format: "json",
      toolPaths: {},
    });

    expect(onModel.prompts[0]).toContain("<repo_context>");
    expect(onModel.prompts[0]).toContain("## File: src/receipt.ts:");
    expect(onModel.prompts[0]).toContain("const dollars = total(items);");
    expect(on.report.context).toBeDefined();
    expect(on.report.context?.files).toBeGreaterThan(0);
    expect(on.report.context?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(on.report.findings.map((entry) => `${entry.path}:${entry.line}`)).toContain(
      "src/pricing.ts:4",
    );
    expect(on.report.walkthrough.risks.some((note) => note.startsWith("repo context:"))).toBe(true);
  }, 30_000);

  test("the walkthrough note names the token budget when a candidate is dropped", async () => {
    const big = Array.from({ length: 120 }, (_, index) => `export const line${index} = ${index};`).join("\n");
    const env = repo(
      { "src/big.ts": `${big}\n`, "src/small.ts": "export const small = 1;\n" },
      "review:\n  context: auto\nbudget:\n  contextTokens: 60\n",
    );
    overlay(env, {
      "src/main.ts": 'import { line0 } from "./big";\nimport { small } from "./small";\n\nexport const value = small;\n',
    });
    const model = scriptedModel(() => cleanReview);
    const result = await reviewLocal({
      cwd: env.root,
      config: configFor(env),
      modelClient: model.client,
      format: "json",
      toolPaths: {},
    });

    const note = result.report.walkthrough.risks.find((entry) => entry.startsWith("repo context:"));
    expect(note).toBeDefined();
    expect(note).toContain("candidate(s) skipped for the token budget");
    expect(result.report.context?.files).toBeGreaterThan(0);
  }, 30_000);
});
