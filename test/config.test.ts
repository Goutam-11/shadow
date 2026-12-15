import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError, formatConfigCheck, loadConfig, sourceOf } from "../src/config.ts";

const scratchDirs: string[] = [];

interface Scratch {
  root: string;
  cwd: string;
  home: string;
}

function scratch(): Scratch {
  const root = mkdtempSync(join(tmpdir(), "shadow-config-"));
  scratchDirs.push(root);
  const cwd = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, cwd, home };
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function repoFile(env: Scratch, text: string): void {
  write(join(env.cwd, ".review.yml"), text);
}

function userFile(env: Scratch, text: string): void {
  write(join(env.home, ".config", "shadow", "config.yml"), text);
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("loadConfig", () => {
  test("missing files are not an error and defaults are used", () => {
    const env = scratch();
    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.files.repo.found).toBe(false);
    expect(loaded.files.user.found).toBe(false);
    expect(loaded.config.version).toBe(1);
    expect(loaded.config.model).toBe("deepseek-v4.1-flash");
    expect(loaded.config.review.skipDrafts).toBe(true);
    expect(loaded.config.review.verify).toBe("off");
    expect(loaded.config.tools.semgrep).toBe("on");
    expect(loaded.config.tools.tests).toBe("off");
    expect(loaded.config.budget.maxInlineComments).toBe(5);
    expect(sourceOf(loaded, ["model"])).toBe("default");
  });

  test("repo value beats the user value and every value records its source", () => {
    const env = scratch();
    userFile(env, "model: user-model\nbudget:\n  maxInlineComments: 5\n");
    repoFile(env, "model: repo-model\n");

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.config.model).toBe("repo-model");
    expect(loaded.config.budget.maxInlineComments).toBe(5);
    expect(sourceOf(loaded, ["model"])).toBe("repo");
    expect(sourceOf(loaded, ["budget", "maxInlineComments"])).toBe("user");
    expect(sourceOf(loaded, ["version"])).toBe("default");
    expect(loaded.files.repo.found).toBe(true);
    expect(loaded.files.user.found).toBe(true);
  });

  test("deep merge preserves untouched user keys and replaces arrays wholesale", () => {
    const env = scratch();
    userFile(
      env,
      [
        "review:",
        "  instructions: user text",
        "  ignore: [\"a/**\"]",
        "  rules:",
        "    \"ruff/F401\": off",
        "    \"mypy/arg-type\": off",
        "",
      ].join("\n"),
    );
    repoFile(
      env,
      ["review:", "  ignore: [\"b/**\"]", "  rules:", "    \"ruff/F401\": on", ""].join("\n"),
    );

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.config.review.instructions).toBe("user text");
    expect(loaded.config.review.ignore).toEqual(["b/**"]);
    expect(loaded.config.review.rules["ruff/F401"]).toBe("on");
    expect(loaded.config.review.rules["mypy/arg-type"]).toBe("off");
    expect(sourceOf(loaded, ["review", "ignore"])).toBe("repo");
    expect(sourceOf(loaded, ["review", "instructions"])).toBe("user");
    expect(sourceOf(loaded, ["review", "rules", "mypy/arg-type"])).toBe("user");
  });

  test("normalizes tool booleans and rule toggles to on/off/auto", () => {
    const env = scratch();
    repoFile(
      env,
      [
        "tools:",
        "  eslint: false",
        "  semgrep: true",
        "  ruff: auto",
        "review:",
        "  rules:",
        "    \"ruff/F401\": off",
        "",
      ].join("\n"),
    );

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.config.tools.eslint).toBe("off");
    expect(loaded.config.tools.semgrep).toBe("on");
    expect(loaded.config.tools.ruff).toBe("auto");
    expect(loaded.config.tools.biome).toBe("auto");
    expect(loaded.config.review.rules["ruff/F401"]).toBe("off");
  });

  test("tools.tests is opt-in and tools.testCommand is validated", () => {
    const env = scratch();
    repoFile(
      env,
      ["tools:", "  tests: auto", "  testCommand: \"bun test --filter install\"", ""].join("\n"),
    );

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });
    expect(loaded.config.tools.tests).toBe("auto");
    expect(loaded.config.tools.testCommand).toBe("bun test --filter install");
    expect(sourceOf(loaded, ["tools", "tests"])).toBe("repo");
    expect(sourceOf(loaded, ["tools", "testCommand"])).toBe("repo");
  });

  test("tools.tests rejects on and tools.testCommand rejects an empty string", () => {
    const on = scratch();
    repoFile(on, "tools:\n  tests: on\n");
    expect(() => loadConfig({ cwd: on.cwd, home: on.home })).toThrow(/tools\.tests must be auto or off/);

    const empty = scratch();
    repoFile(empty, "tools:\n  testCommand: \"  \"\n");
    expect(() => loadConfig({ cwd: empty.cwd, home: empty.home })).toThrow(
      /tools\.testCommand must be a non-empty string/,
    );
  });

  test("review.context defaults to off, accepts auto, and rejects anything else", () => {
    const env = scratch();
    const loaded = loadConfig({ cwd: env.cwd, home: env.home });
    expect(loaded.config.review.context).toBe("off");
    expect(sourceOf(loaded, ["review", "context"])).toBe("default");

    repoFile(env, "review:\n  context: auto\n");
    const auto = loadConfig({ cwd: env.cwd, home: env.home });
    expect(auto.config.review.context).toBe("auto");
    expect(sourceOf(auto, ["review", "context"])).toBe("repo");

    const invalid = scratch();
    repoFile(invalid, "review:\n  context: always\n");
    expect(() => loadConfig({ cwd: invalid.cwd, home: invalid.home })).toThrow(
      /review\.context must be off or auto/,
    );
  });

  test("budget.contextTokens defaults to 15000, is validated, and config check shows both keys", () => {
    const env = scratch();
    const loaded = loadConfig({ cwd: env.cwd, home: env.home });
    expect(loaded.config.budget.contextTokens).toBe(15_000);

    repoFile(env, "review:\n  context: auto\nbudget:\n  contextTokens: 4000\n");
    const custom = loadConfig({ cwd: env.cwd, home: env.home });
    expect(custom.config.budget.contextTokens).toBe(4_000);
    expect(sourceOf(custom, ["budget", "contextTokens"])).toBe("repo");

    const rendered = formatConfigCheck(custom);
    expect(rendered).toContain('review.context = "auto" (repo)');
    expect(rendered).toContain("budget.contextTokens = 4000 (repo)");

    const zero = scratch();
    repoFile(zero, "budget:\n  contextTokens: 0\n");
    expect(() => loadConfig({ cwd: zero.cwd, home: zero.home })).toThrow(
      /budget\.contextTokens must be at least 1/,
    );

    const huge = scratch();
    repoFile(huge, "budget:\n  contextTokens: 200000\n");
    expect(() => loadConfig({ cwd: huge.cwd, home: huge.home })).toThrow(
      /budget\.contextTokens must be at most 150000/,
    );

    const text = scratch();
    repoFile(text, "budget:\n  contextTokens: lots\n");
    expect(() => loadConfig({ cwd: text.cwd, home: text.home })).toThrow(
      /budget\.contextTokens must be a number/,
    );
  });

  test("an unknown top-level key is an error that names the key", () => {
    const env = scratch();
    repoFile(env, "modl: deepseek-v4.1-flash\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(/"modl"/);
  });

  test("an unknown nested key is an error that names the full path", () => {
    const env = scratch();
    repoFile(env, "review:\n  ignor: []\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(/review\.ignor/);
  });

  test("version must be 1", () => {
    const env = scratch();
    repoFile(env, "version: 2\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(/version must be 1/);
  });

  test("model must be a string", () => {
    const env = scratch();
    repoFile(env, "model: 7\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(/model must be a string/);
  });

  test("review.verify accepts off and candidates", () => {
    const env = scratch();
    repoFile(env, "review:\n  verify: candidates\n");

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.config.review.verify).toBe("candidates");
    expect(sourceOf(loaded, ["review", "verify"])).toBe("repo");
  });

  test("review.verify rejects anything else", () => {
    const env = scratch();
    repoFile(env, "review:\n  verify: on\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(
      /review\.verify must be off or candidates/,
    );
  });

  test("review.ignore must be an array of strings", () => {
    const env = scratch();
    repoFile(env, "review:\n  ignore: \"docs/**\"\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(
      /review\.ignore must be an array of strings/,
    );
  });

  test("review.allowEnv defaults to false and must be a boolean", () => {
    const env = scratch();
    const loaded = loadConfig({ cwd: env.cwd, home: env.home });
    expect(loaded.config.review.allowEnv).toBe(false);
    expect(sourceOf(loaded, ["review", "allowEnv"])).toBe("default");

    repoFile(env, "review:\n  allowEnv: true\n");
    const allowed = loadConfig({ cwd: env.cwd, home: env.home });
    expect(allowed.config.review.allowEnv).toBe(true);
    expect(sourceOf(allowed, ["review", "allowEnv"])).toBe("repo");

    const invalid = scratch();
    repoFile(invalid, "review:\n  allowEnv: yes\n");
    expect(() => loadConfig({ cwd: invalid.cwd, home: invalid.home })).toThrow(
      /review\.allowEnv must be a boolean/,
    );
  });

  test("repoConfig overrides the working-tree repo layer (base-ref policy)", () => {
    const env = scratch();
    repoFile(env, "review:\n  instructions: working tree policy\n");

    const loaded = loadConfig({
      cwd: env.cwd,
      home: env.home,
      repoConfig: {
        path: ".review.yml (base)",
        content: "review:\n  instructions: base policy\n",
      },
    });
    expect(loaded.config.review.instructions).toBe("base policy");
    expect(loaded.files.repo).toEqual({ path: ".review.yml (base)", found: true });
    expect(sourceOf(loaded, ["review", "instructions"])).toBe("repo");

    const missing = loadConfig({
      cwd: env.cwd,
      home: env.home,
      repoConfig: { path: ".review.yml (base)", content: undefined },
    });
    expect(missing.config.review.instructions).toBe("");
    expect(missing.files.repo.found).toBe(false);
  });

  test("budget.maxInlineComments must be a number", () => {
    const env = scratch();
    repoFile(env, "budget:\n  maxInlineComments: many\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(
      /budget\.maxInlineComments must be a number/,
    );
  });

  test("malformed YAML is reported as a ConfigError, not a raw parser error", () => {
    const env = scratch();
    repoFile(env, "version: 1\nreview: [unclosed\n");

    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(/invalid YAML/);
  });

  test("feedback entries are validated and normalized", () => {
    const env = scratch();
    repoFile(
      env,
      [
        "feedback:",
        '  - path: "src/app.ts"',
        '    rule: "logic/ordering"',
        '    reason: "Intentional for the legacy path."',
        "  - path: docs/notes.md",
        '    reason: "Docs are owned by the writer."',
        "    sha: 9F2C1A4",
        "",
      ].join("\n"),
    );

    const loaded = loadConfig({ cwd: env.cwd, home: env.home });

    expect(loaded.config.feedback).toEqual([
      { path: "src/app.ts", rule: "logic/ordering", reason: "Intentional for the legacy path." },
      { path: "docs/notes.md", reason: "Docs are owned by the writer.", sha: "9f2c1a4" },
    ]);
    expect(sourceOf(loaded, ["feedback"])).toBe("repo");
  });

  test("malformed feedback entries name the offending key", () => {
    const cases: Array<[string, RegExp]> = [
      ['feedback: "nope"\n', /feedback must be a list/],
      ["feedback:\n  - reason: r\n", /feedback\[0\]\.path/],
      ["feedback:\n  - path: a.ts\n", /feedback\[0\]\.reason/],
      ['feedback:\n  - path: a.ts\n    reason: "  "\n', /feedback\[0\]\.reason/],
      ["feedback:\n  - path: a.ts\n    reason: r\n    sha: abc\n", /feedback\[0\]\.sha/],
      ["feedback:\n  - path: a.ts\n    reason: r\n    sevrity: x\n", /feedback\[0\]\.sevrity/],
      ["feedback:\n  - path: a.ts\n    reason: r\n    rule: 7\n", /feedback\[0\]\.rule/],
      ["feedback:\n  - path: 7\n    reason: r\n", /feedback\[0\]\.path/],
    ];

    for (const [text, pattern] of cases) {
      const env = scratch();
      repoFile(env, text);
      expect(() => loadConfig({ cwd: env.cwd, home: env.home })).toThrow(pattern);
    }
  });
});
