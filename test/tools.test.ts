import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { runTools } from "../src/tools.ts";

const roots: string[] = [];

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-tools-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content);
}

function findRuff(): string | undefined {
  const fromPath = Bun.which("ruff");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "home", ".local", "bin", "ruff");
  return existsSync(local) ? local : undefined;
}

const python = `"""Bake plugin assets."""

from pathlib import Path


# The cache directory is not implemented yet.
import os


def bake(package: str) -> str:
    return Path(package).stem
`;

function diffFile(content: string, ranges: DiffFile["ranges"]): DiffFile {
  return {
    path: "src/bake.py",
    status: "added",
    additions: content.split("\n").length - 1,
    deletions: 0,
    content,
    ranges,
    truncated: false,
    keptLines: content.split("\n").length - 1,
    totalLines: content.split("\n").length - 1,
  };
}

const ruffPath = findRuff();
const ruffTest = ruffPath === undefined ? test.skip : test;

function findGitleaks(): string | undefined {
  const fromPath = Bun.which("gitleaks");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "tools", "gitleaks");
  return existsSync(local) ? local : undefined;
}

const gitleaksPath = findGitleaks();
const gitleaksTest = gitleaksPath === undefined ? test.skip : test;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("runTools", () => {
  test("an explicitly disabled tool reports disabled, not a missing config", () => {
    const root = scratch();
    write(root, "package.json", '{"name":"fixture"}\n');
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
    config.tools.eslint = "off";

    const result = runTools({ cwd: root, files: [], config });

    const eslint = result.outcomes.find((item) => item.name === "eslint");
    expect(eslint?.status).toBe("skipped");
    expect(eslint?.detail).toBe("disabled by tools.eslint");
  });

  gitleaksTest("a tool match outside the diff is not counted as a finding", () => {
    const gitleaks = gitleaksPath;
    if (gitleaks === undefined) return;

    const root = scratch();
    write(root, "secret.txt", `token = "ghp_${"a".repeat(36)}"\n`);
    write(root, "src/app.ts", "export const a = 1;\n");
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;

    const result = runTools({
      cwd: root,
      files: [
        {
          path: "src/app.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          content: "export const a = 2;\n",
          ranges: [{ start: 1, end: 1 }],
          truncated: false,
          keptLines: 1,
          totalLines: 1,
        },
      ],
      config,
      paths: { gitleaks },
    });

    const outcome = result.outcomes.find((item) => item.name === "gitleaks");
    expect(outcome?.status).toBe("ok");
    expect(outcome?.findings).toBe(0);
    expect(outcome?.detail).toBe("0 finding(s)");
    expect(result.findings.some((finding) => finding.rule.startsWith("gitleaks/"))).toBe(false);
  });

  ruffTest("ruff findings become ReviewReport findings on changed lines", () => {
    const ruff = ruffPath;
    if (ruff === undefined) return;

    const root = scratch();
    write(root, "pyproject.toml", "[project]\nname = \"fixture\"\nversion = \"0.0.0\"\n");
    write(root, "src/bake.py", python);
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;

    const result = runTools({
      cwd: root,
      files: [diffFile(python, [{ start: 1, end: 12 }])],
      config,
      paths: { ruff },
    });

    const finding = result.findings.find((item) => item.rule === "ruff/F401");
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/bake.py");
    expect(finding?.line).toBe(7);
    expect(finding?.severity).toBe("nit");
    expect(finding?.category).toBe("style");
    expect(finding?.evidence).toBe("ruff F401");
    expect(result.notes.some((note) => note.includes("ruff"))).toBe(true);
  });

  ruffTest("a finding outside the changed hunks is dropped", () => {
    const ruff = ruffPath;
    if (ruff === undefined) return;

    const root = scratch();
    write(root, "pyproject.toml", "[project]\nname = \"fixture\"\nversion = \"0.0.0\"\n");
    write(root, "src/bake.py", python);
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;

    const result = runTools({
      cwd: root,
      files: [diffFile(python, [{ start: 8, end: 12 }])],
      config,
      paths: { ruff },
    });

    expect(result.findings.some((item) => item.rule === "ruff/F401")).toBe(false);
  });

  test("a missing or crashed tool is a note, never a throw", () => {
    const root = scratch();
    write(root, "pyproject.toml", "[project]\nname = \"fixture\"\nversion = \"0.0.0\"\n");
    write(root, "src/bake.py", python);
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
    // Isolate the missing/crashed ruff binary; unrelated ambient linters on
    // PATH must not decide whether this test finishes inside its timeout.
    config.tools.eslint = "off";
    config.tools.biome = "off";
    config.tools.mypy = "off";
    config.tools.semgrep = "off";
    config.tools.gitleaks = "off";
    config.tools.osv = "off";
    config.tools.tests = "off";

    const result = runTools({
      cwd: root,
      files: [diffFile(python, [{ start: 1, end: 12 }])],
      config,
      paths: { ruff: join(root, "missing-ruff") },
    });

    expect(result.findings).toEqual([]);
    expect(result.notes.some((note) => note.includes("ruff"))).toBe(true);

    const crashedRuff = join(root, "crashed-ruff");
    writeFileSync(crashedRuff, "#!/bin/sh\nexit 7\n");
    chmodSync(crashedRuff, 0o755);
    const crashed = runTools({
      cwd: root,
      files: [diffFile(python, [{ start: 1, end: 12 }])],
      config,
      paths: { ruff: crashedRuff },
    });

    expect(crashed.findings).toEqual([]);
    expect(crashed.notes.some((note) => note.includes("ruff"))).toBe(true);
  });
});
