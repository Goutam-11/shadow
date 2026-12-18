import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { TOOL_PINS, runTools, type ToolName, type ToolPaths } from "../src/tools.ts";

/**
 * End-to-end probes for the real tool CLIs. Each test skips when its binary is
 * absent, so CI stays portable; CI installs ruff and the tsc dev dependency is
 * always present. Locally the .shadow toolchain supplies all seven.
 */

const repoRoot = join(import.meta.dir, "..");
const localTools: ToolPaths = {
  tsc: join(repoRoot, "node_modules", ".bin", "tsc"),
  eslint: join(repoRoot, ".shadow", "tools", "npm", "node_modules", ".bin", "eslint"),
  biome: join(repoRoot, ".shadow", "tools", "npm", "node_modules", ".bin", "biome"),
  ruff: join(repoRoot, ".shadow", "home", ".local", "bin", "ruff"),
  mypy: join(repoRoot, ".shadow", "home", ".local", "bin", "mypy"),
  semgrep: join(repoRoot, ".shadow", "home", ".local", "bin", "semgrep"),
  gitleaks: join(repoRoot, ".shadow", "tools", "gitleaks"),
  osv: join(repoRoot, ".shadow", "tools", "osv-scanner"),
};

const roots: string[] = [];
const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(repoRoot, ".shadow", "home") };

function toolPath(name: ToolName): string | undefined {
  const local = localTools[name];
  if (local !== undefined && existsSync(local)) return local;
  return Bun.which(name) ?? undefined;
}

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-tool-int-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function diffFile(path: string, content: string, lines: number): DiffFile {
  return {
    path,
    status: "added",
    additions: lines,
    deletions: 0,
    content,
    ranges: lines > 0 ? [{ start: 1, end: lines }] : [],
    truncated: false,
    keptLines: lines,
    totalLines: lines,
  };
}

function configFor(root: string) {
  return loadConfig({ cwd: root, home: join(root, "home") }).config;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("real tool CLIs", () => {
  const tsc = toolPath("tsc");
  const tscTest = tsc === undefined ? test.skip : test;
  tscTest("tsc diagnostics become findings", () => {
    if (tsc === undefined) return;
    const root = scratch();
    write(root, "package.json", '{"type":"module"}\n');
    write(
      root,
      "tsconfig.json",
      '{"compilerOptions":{"strict":true,"noEmit":true,"target":"ESNext","module":"ESNext"},"include":["src"]}\n',
    );
    const source = 'export const n: number = "x";\n';
    write(root, "src/a.ts", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/a.ts", source, 1)],
      config: configFor(root),
      env,
      paths: { tsc },
    });

    const finding = result.findings.find((item) => item.rule.startsWith("tsc/TS2322"));
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/a.ts");
    expect(finding?.line).toBe(1);
    expect(finding?.severity).toBe("major");
  });

  const eslint = toolPath("eslint");
  const eslintTest = eslint === undefined ? test.skip : test;
  eslintTest("eslint messages become findings", () => {
    if (eslint === undefined) return;
    const root = scratch();
    write(root, "package.json", '{"type":"module"}\n');
    write(
      root,
      "eslint.config.js",
      'export default [{ files: ["**/*.js"], rules: { "no-debugger": "error", "no-unused-vars": "warn" } }];\n',
    );
    const source = "export function f() { debugger; const x = 1; }\n";
    write(root, "src/a.js", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/a.js", source, 1)],
      config: configFor(root),
      env,
      paths: { eslint },
    });

    expect(result.findings.some((item) => item.rule === "eslint/no-debugger" && item.severity === "major")).toBe(true);
    expect(result.findings.some((item) => item.rule === "eslint/no-unused-vars" && item.severity === "minor")).toBe(true);
  });

  const biome = toolPath("biome");
  const biomeTest = biome === undefined ? test.skip : test;
  biomeTest("biome diagnostics become findings on their line", () => {
    if (biome === undefined) return;
    const root = scratch();
    write(root, "package.json", '{"type":"module"}\n');
    write(root, "biome.json", '{"linter":{"enabled":true,"rules":{"recommended":true}}}\n');
    const source = "export function f() { debugger; const x = 1; }\n";
    write(root, "src/a.js", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/a.js", source, 1)],
      config: configFor(root),
      env,
      paths: { biome },
    });

    const finding = result.findings.find((item) => item.rule.includes("noDebugger"));
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/a.js");
    expect(finding?.line).toBe(1);
  });

  const ruff = toolPath("ruff");
  const ruffTest = ruff === undefined ? test.skip : test;
  ruffTest("ruff F401 becomes a finding", () => {
    if (ruff === undefined) return;
    const root = scratch();
    write(root, "pyproject.toml", '[project]\nname = "probe"\nversion = "0.0.0"\n');
    const source = "import os\n";
    write(root, "src/bad.py", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/bad.py", source, 1)],
      config: configFor(root),
      env,
      paths: { ruff },
    });

    const finding = result.findings.find((item) => item.rule === "ruff/F401");
    expect(finding).toBeDefined();
    expect(finding?.line).toBe(1);
  });

  const mypy = toolPath("mypy");
  const mypyTest = mypy === undefined ? test.skip : test;
  mypyTest("mypy errors become findings", () => {
    if (mypy === undefined) return;
    const root = scratch();
    write(root, "pyproject.toml", '[project]\nname = "probe"\nversion = "0.0.0"\n');
    const source = 'def f() -> int:\n    return "x"\n';
    write(root, "src/bad.py", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/bad.py", source, 2)],
      config: configFor(root),
      env,
      paths: { mypy },
    });

    const finding = result.findings.find((item) => item.rule === "mypy/return-value");
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/bad.py");
    expect(finding?.line).toBe(2);
    expect(finding?.severity).toBe("major");
  });

  const semgrep = toolPath("semgrep");
  const semgrepTest = semgrep === undefined ? test.skip : test;
  semgrepTest("semgrep rules become findings", () => {
    if (semgrep === undefined) return;
    const root = scratch();
    write(
      root,
      ".semgrep.yml",
      [
        "rules:",
        "  - id: shadow.no-eval",
        "    languages: [python]",
        "    severity: ERROR",
        "    message: Avoid eval",
        "    pattern: eval(...)",
        "",
      ].join("\n"),
    );
    const source = 'eval("1")\n';
    write(root, "src/bad.py", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("src/bad.py", source, 1)],
      config: configFor(root),
      env,
      paths: { semgrep },
    });

    const finding = result.findings.find((item) => item.rule === "semgrep/shadow.no-eval");
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("src/bad.py");
    expect(finding?.line).toBe(1);
    expect(finding?.severity).toBe("major");
  });

  const gitleaks = toolPath("gitleaks");
  const gitleaksTest = gitleaks === undefined ? test.skip : test;
  gitleaksTest("gitleaks leaks become blocker findings", () => {
    if (gitleaks === undefined) return;
    const root = scratch();
    // Built at runtime so no literal token-shaped value exists in the repo.
    const source = `github_token = ${["ghp", "123456789012345678901234567890123456"].join("_")}\n`;
    write(root, "config.ts", source);

    const result = runTools({
      cwd: root,
      files: [diffFile("config.ts", source, 1)],
      config: configFor(root),
      env,
      paths: { gitleaks },
    });

    const finding = result.findings.find((item) => item.rule === "gitleaks/github-pat");
    expect(finding).toBeDefined();
    expect(finding?.path).toBe("config.ts");
    expect(finding?.line).toBe(1);
    expect(finding?.severity).toBe("blocker");
    expect(finding?.category).toBe("security");
  });

  // D12: OSV is optional, so this asserts the installed binary matches the pin
  // the runner checks before it will scan. CI installs the pinned release.
  const osv = toolPath("osv");
  const osvTest = osv === undefined ? test.skip : test;
  osvTest("osv-scanner matches the pinned version", () => {
    if (osv === undefined) return;
    const result = Bun.spawnSync([osv, "--version"]);
    expect(result.stdout.toString() + result.stderr.toString()).toContain(TOOL_PINS.osv);
  });
});
