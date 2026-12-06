import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { attemptedTools } from "../src/review/pipeline.ts";
import { runTools, type ToolOutcome } from "../src/tools.ts";

/**
 * P3 test-execution evidence. These tests use real `bun test` runs in a
 * throwaway fixture repo; no network and no model.
 */

const roots: string[] = [];

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-tests-tool-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

/** Only the tests runner is enabled; the linters have their own tests. */
function configFor(root: string) {
  const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.gitleaks = "off";
  return config;
}

/** The ambient env must not decide these tests; CI sets SHADOW_TESTS=auto. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.SHADOW_TESTS;
  return env;
}

function packageJson(root: string): void {
  write(root, "package.json", '{"name":"fixture","type":"module"}\n');
}

/** A changed file so the run is a review, not the empty-diff short circuit. */
function changedFile(): DiffFile {
  return {
    path: "README.md",
    status: "modified",
    additions: 1,
    deletions: 0,
    content: "# fixture\n",
    ranges: [{ start: 1, end: 1 }],
    truncated: false,
    keptLines: 1,
    totalLines: 1,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("test-execution evidence", () => {
  test("a failing fixture test produces a failed test outcome and counts", () => {
    const root = scratch();
    packageJson(root);
    write(
      root,
      "fixture.test.ts",
      [
        'import { expect, test } from "bun:test";',
        'test("passes", () => expect(1 + 1).toBe(2));',
        'test("fails", () => expect(1).toBe(2));',
        "",
      ].join("\n"),
    );
    const config = configFor(root);
    config.tools.tests = "auto";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain("1 failed");
    expect(outcome?.detail).toContain("1 passed");
    expect(result.tests?.status).toBe("failed");
    expect(result.tests?.command).toBe("bun test");
    expect(result.tests?.failed).toBe(1);
    expect(result.tests?.passed).toBe(1);
    expect(result.tests?.output).toContain("(fail) fails");
    expect(result.findings).toEqual([]);
    expect(result.notes.some((note) => note.startsWith("tests: failed"))).toBe(true);
  });

  test("a missing test command skips cleanly", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "auto";
    config.tools.testCommand = "shadow-no-such-test-command-xyz";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toContain("test command not found");
    expect(result.tests).toBeUndefined();
  });

  test("tools.tests: off never runs the command", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "off";
    config.tools.testCommand = "touch should-not-exist.txt";
    expect(config.tools.tests).toBe("off");

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toBe("disabled by tools.tests");
    expect(result.tests).toBeUndefined();
    expect(existsSync(join(root, "should-not-exist.txt"))).toBe(false);
  });

  test("SHADOW_TESTS=auto turns tests on for CI even when the config is off", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "off";
    config.tools.testCommand = "touch ran-in-ci.txt";

    const result = runTools({
      cwd: root,
      files: [changedFile()],
      config,
      env: { ...cleanEnv(), SHADOW_TESTS: "auto" },
    });

    expect(result.outcomes.find((item) => item.name === "tests")?.status).toBe("ok");
    expect(result.tests?.command).toBe("touch ran-in-ci.txt");
    expect(existsSync(join(root, "ran-in-ci.txt"))).toBe(true);
  });

  test("auto without a manifest skips instead of guessing", () => {
    const root = scratch();
    const config = configFor(root);
    config.tools.tests = "auto";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toBe("no test manifest");
  });

  test("a manifest with no test files skips instead of failing", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "auto";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toBe("no test files collected");
    expect(result.tests).toBeUndefined();
  });

  test("a failure that mentions 'no tests ran' is not swallowed", () => {
    const root = scratch();
    packageJson(root);
    write(
      root,
      "phrase.test.ts",
      [
        'import { expect, test } from "bun:test";',
        'test("fails and mentions the phrase", () => {',
        '  console.log("no tests ran");',
        '  expect(1).toBe(2);',
        "});",
        "",
      ].join("\n"),
    );
    const config = configFor(root);
    config.tools.tests = "auto";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toContain("1 failed");
    expect(result.tests?.status).toBe("failed");
  });

  test("counts are parsed from the full output, not the prompt tail", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "auto";
    config.tools.testCommand =
      "printf ' 7 pass\\n 2 fail\\n'; head -c 4000 /dev/zero | tr '\\0' x; exit 1";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    expect(result.tests?.status).toBe("failed");
    expect(result.tests?.passed).toBe(7);
    expect(result.tests?.failed).toBe(2);
    expect(result.tests?.summary).toBe("2 failed, 7 passed");
    expect(result.tests?.output).toContain("[output truncated]");
    expect(result.tests?.output).not.toContain("7 pass");
  });

  test("a crashed test command is a note, not a gate failure", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "auto";
    config.tools.testCommand = "kill -9 $$";

    const result = runTools({ cwd: root, files: [changedFile()], config, env: cleanEnv() });

    const outcome = result.outcomes.find((item) => item.name === "tests");
    expect(outcome?.status).toBe("failed");
    expect(result.tests?.status).toBe("crashed");
    expect(result.findings).toEqual([]);
    expect(result.notes.some((note) => note.includes("tests: failed"))).toBe(true);

    // D10: only lint/security tools feed `allAttemptedFailed`; tests never do.
    const crashedTests: ToolOutcome = {
      name: "tests",
      status: "failed",
      detail: "crashed",
      findings: 0,
    };
    const crashedRuff: ToolOutcome = {
      name: "ruff",
      status: "failed",
      detail: "crashed",
      findings: 0,
    };
    expect(attemptedTools([crashedTests]).map((item) => item.name)).toEqual([]);
    expect(attemptedTools([crashedTests, crashedRuff]).map((item) => item.name)).toEqual(["ruff"]);
  });

  test("the test child env has no GitHub or model credentials", () => {
    const root = scratch();
    packageJson(root);
    const config = configFor(root);
    config.tools.tests = "auto";
    config.tools.testCommand = "env > test-env.txt";

    const result = runTools({
      cwd: root,
      files: [changedFile()],
      config,
      env: {
        ...cleanEnv(),
        GITHUB_TOKEN: "ghs_review-token",
        GH_TOKEN: "ghs_review-token",
        OPENCODE_API_KEY: "sk-model-key",
        SHADOW_APP_ID: "123456",
        NPM_TOKEN: "npm_unrelated-secret",
        GITHUB_ENV: "/tmp/should-not-be-writable",
      },
    });

    expect(result.outcomes.find((item) => item.name === "tests")?.status).toBe("ok");
    const seen = readFileSync(join(root, "test-env.txt"), "utf8");
    expect(seen).not.toContain("GITHUB_TOKEN");
    expect(seen).not.toContain("GH_TOKEN");
    expect(seen).not.toContain("OPENCODE_API_KEY");
    expect(seen).not.toContain("ghs_review-token");
    expect(seen).not.toContain("sk-model-key");
    expect(seen).not.toContain("GITHUB_ENV");
    // The name pattern is the backstop for `secrets: inherit`.
    expect(seen).not.toContain("SHADOW_APP_ID");
    expect(seen).not.toContain("123456");
    expect(seen).not.toContain("NPM_TOKEN");
    expect(seen).not.toContain("npm_unrelated-secret");
  });
});
