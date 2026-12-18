import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { runTools } from "../src/tools.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-quick-wins-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string, mode?: number): string {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  if (mode !== undefined) chmodSync(absolute, mode);
  return absolute;
}

function script(root: string, name: string, lines: readonly string[]): string {
  return write(root, name, `${lines.join("\n")}\n`, 0o755);
}

function changedFile(path: string, content: string): DiffFile {
  return {
    path,
    status: "modified",
    additions: 1,
    deletions: 0,
    content,
    ranges: [{ start: 1, end: 1 }],
    truncated: false,
    keptLines: 1,
    totalLines: 1,
  };
}

function configOff(root: string) {
  const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
  config.tools.eslint = "off";
  config.tools.biome = "off";
  config.tools.ruff = "off";
  config.tools.mypy = "off";
  config.tools.semgrep = "off";
  config.tools.gitleaks = "off";
  config.tools.osv = "off";
  config.tools.tests = "off";
  return config;
}

function versionScript(pin: string, body: readonly string[]): string[] {
  return [
    "#!/bin/sh",
    `if [ "$1" = "--version" ]; then echo "${pin}"; exit 0; fi`,
    ...body,
  ];
}

describe("tool outcome status and filtered notes — issue #51", () => {
  test("tsc diagnostics outside the diff are ok with 0 in diff, not crashed", () => {
    const root = scratch();
    write(root, "package.json", '{"name":"fixture"}\n');
    write(root, "src/app.ts", "export const a = 1;\n");
    const tsc = script(
      root,
      "fake-tsc",
      versionScript("5.9.3", [
        'echo "src/other.ts(3,1): error TS2322: Type string is not assignable." >&2',
        "exit 1",
      ]),
    );
    const result = runTools({
      cwd: root,
      files: [changedFile("src/app.ts", "export const a = 1;\n")],
      config: configOff(root),
      paths: { tsc },
    });

    const outcome = result.outcomes.find((item) => item.name === "tsc");
    expect(outcome?.status).toBe("ok");
    expect(outcome?.detail).toBe("0 finding(s) in diff; 1 diagnostic(s) outside changed lines");
    expect(result.findings).toEqual([]);
    expect(result.notes).toContain(
      "tsc: ok — 0 finding(s) in diff; 1 diagnostic(s) outside changed lines",
    );
  });

  test("tsc crash with no diagnostic is failed", () => {
    const root = scratch();
    write(root, "package.json", '{"name":"fixture"}\n');
    write(root, "src/app.ts", "export const a = 1;\n");
    const tsc = script(root, "fake-tsc", versionScript("5.9.3", ['echo "boom" >&2', "exit 7"]));
    const result = runTools({
      cwd: root,
      files: [changedFile("src/app.ts", "export const a = 1;\n")],
      config: configOff(root),
      paths: { tsc },
    });

    const outcome = result.outcomes.find((item) => item.name === "tsc");
    expect(outcome?.status).toBe("failed");
    expect(outcome?.detail).toBe("boom");
  });

  test("review.rules and --suppress drop tool findings from outcomes, notes and caps", () => {
    const root = scratch();
    write(root, "package.json", '{"name":"fixture"}\n');
    write(root, "src/app.ts", "export const a = 1;\n");
    const tsc = script(
      root,
      "fake-tsc",
      versionScript("5.9.3", [
        'echo "src/app.ts(1,1): error TS2322: Type string is not assignable." >&2',
        "exit 1",
      ]),
    );
    const files = [changedFile("src/app.ts", "export const a = 1;\n")];

    const ruleOff = configOff(root);
    ruleOff.review.rules["tsc/TS2322"] = "off";
    const suppressedByRule = runTools({ cwd: root, files, config: ruleOff, paths: { tsc } });
    const byRule = suppressedByRule.outcomes.find((item) => item.name === "tsc");
    expect(suppressedByRule.findings).toEqual([]);
    expect(suppressedByRule.rawFindings).toHaveLength(1);
    expect(byRule?.status).toBe("ok");
    expect(byRule?.detail).toBe("0 finding(s) in diff");
    expect(suppressedByRule.notes).toContain("tsc: ok — 0 finding(s) in diff");

    const suppressedByFlag = runTools({
      cwd: root,
      files,
      config: configOff(root),
      paths: { tsc },
      suppress: ["tsc/TS2322"],
    });
    const byFlag = suppressedByFlag.outcomes.find((item) => item.name === "tsc");
    expect(suppressedByFlag.findings).toEqual([]);
    expect(suppressedByFlag.rawFindings).toHaveLength(1);
    expect(byFlag?.detail).toBe("0 finding(s) in diff");
    expect(suppressedByFlag.notes).toContain("tsc: ok — 0 finding(s) in diff");

    const kept = runTools({ cwd: root, files, config: configOff(root), paths: { tsc } });
    expect(kept.findings).toHaveLength(1);
    expect(kept.outcomes.find((item) => item.name === "tsc")?.detail).toBe("1 diagnostic(s)");
    expect(kept.notes).toContain("tsc: ok — 1 diagnostic(s)");
  });

  test("mypy outside diagnostics are ok; crash is failed; clean is ok", () => {
    const root = scratch();
    write(root, "pyproject.toml", '[project]\nname = "fixture"\nversion = "0.0.0"\n');
    write(root, "src/app.py", "x: int = 1\n");
    const files = [changedFile("src/app.py", "x: int = 1\n")];

    const outsideMypy = script(
      root,
      "mypy-outside",
      versionScript("2.4.1", [
        'echo "src/other.py:3:1: error: Incompatible return value type  [return-value]" >&2',
        "exit 1",
      ]),
    );
    const outside = configOff(root);
    outside.tools.mypy = "on";
    const outsideResult = runTools({
      cwd: root,
      files,
      config: outside,
      paths: { mypy: outsideMypy },
    });
    const outsideOutcome = outsideResult.outcomes.find((item) => item.name === "mypy");
    expect(outsideOutcome?.status).toBe("ok");
    expect(outsideOutcome?.detail).toBe(
      "0 finding(s) in diff; 1 diagnostic(s) outside changed lines",
    );
    expect(outsideResult.findings).toEqual([]);

    const crashedMypy = script(root, "mypy-crash", versionScript("2.4.1", ['echo "fatal" >&2', "exit 2"]));
    const crashedConfig = configOff(root);
    crashedConfig.tools.mypy = "on";
    const crashed = runTools({
      cwd: root,
      files,
      config: crashedConfig,
      paths: { mypy: crashedMypy },
    });
    expect(crashed.outcomes.find((item) => item.name === "mypy")?.status).toBe("failed");

    const cleanMypy = script(root, "mypy-clean", versionScript("2.4.1", ["exit 0"]));
    const cleanConfig = configOff(root);
    cleanConfig.tools.mypy = "on";
    const clean = runTools({
      cwd: root,
      files,
      config: cleanConfig,
      paths: { mypy: cleanMypy },
    });
    const cleanOutcome = clean.outcomes.find((item) => item.name === "mypy");
    expect(cleanOutcome?.status).toBe("ok");
    expect(cleanOutcome?.detail).toBe("clean");
  });
});
