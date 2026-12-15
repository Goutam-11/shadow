import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { runTools } from "../src/tools.ts";

const repoRoot = join(import.meta.dir, "..");
const ruleFile = join(repoRoot, ".semgrep.yml");

/** Every non-`no-*` rule added by issue #24 needs a probe that actually fires. */
const NEW_RULES = [
  "shadow.exec-string-concat",
  "shadow.sql-string-concat",
  "shadow.sql-string-concat-python",
  "shadow.dangerously-set-inner-html",
  "shadow.path-join-user-input",
  "shadow.pickle-loads",
  "shadow.unsafe-yaml-load",
  "shadow.disabled-tls-verification",
  "shadow.disabled-tls-verification-python",
  "shadow.hardcoded-credential",
  "shadow.hardcoded-credential-python",
] as const;

function findSemgrep(): string | undefined {
  const fromPath = Bun.which("semgrep");
  if (fromPath) return fromPath;
  const local = join(repoRoot, ".shadow", "home", ".local", "bin", "semgrep");
  return existsSync(local) ? local : undefined;
}

const semgrepPath = findSemgrep();
const semgrepTest = semgrepPath === undefined ? test.skip : test;

const roots: string[] = [];

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-semgrep-rules-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function diffFile(path: string, content: string): DiffFile {
  const lines = content.split("\n").length;
  return {
    path,
    status: "added",
    additions: lines,
    deletions: 0,
    content,
    ranges: [{ start: 1, end: lines }],
    truncated: false,
    keptLines: lines,
    totalLines: lines,
  };
}

// Built at runtime so the repository does not contain secret-shaped literals
// that gitleaks would flag while semgrep still sees a real-looking value.
const githubToken = `ghp_${"a".repeat(30)}`;
const stripeKey = `sk-${"b".repeat(24)}`;
const highEntropy = ["Ab3xK9m", "Q2pL7v", "R4tY8nC"].join("");
const tlsKey = ["reject", "Unauthorized"].join("");

// The probe content is deliberately one sink per line so every finding has a
// stable anchor. Keep this in sync with RULE_PROBES and NEW_RULES.
const tsxProbe = `import { exec, execSync, spawn } from "node:child_process";
import path from "node:path";

export function run(user: string, db: any, req: any) {
  exec(\`ls \${user}\`, () => {});
  exec("ls " + user, () => {});
  execSync("ls " + user);
  spawn("ls " + user, []);
  db.query("SELECT * FROM users WHERE id = " + user);
  db.query(\`SELECT * FROM users WHERE id = \${user}\`);
  path.join("/srv/files", req.query.name);
  path.resolve("/srv/files", req.body.name);
  const tlsAgent = { ${tlsKey}: false };
  const password = "${githubToken}";
  const apiKey = "${stripeKey}";
  const token = process.env.TOKEN;
  const secret = "example-placeholder";
  const tokenName = "primary";
  const tokenLabel = "${githubToken}";
  const privateKey = "${highEntropy}";
  return <div dangerouslySetInnerHTML={{ __html: user }} />;
}
`;

const pyProbe = `import os
import pickle
import ssl

import requests
import yaml


def load(data, cursor, user, ctx):
    pickle.loads(data)
    yaml.load(data)
    yaml.load(data, Loader=yaml.Loader)
    yaml.load(data, Loader=yaml.SafeLoader)
    requests.get("https://example.com", verify=False)
    ssl._create_unverified_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    cursor.execute("SELECT * FROM users WHERE id = " + user)
    cursor.execute(f"SELECT * FROM users WHERE id = {user}")
    password = "${githubToken}"
    api_key = "${stripeKey}"
    token = os.environ["TOKEN"]
    secret = "example-placeholder"
    token_name = "primary"
    token_label = "${githubToken}"
    return password
`;

const cleanProbe = `export function add(left: number, right: number): number {
  return left + right;
}
`;

/** Every new rule needs a probe file; the inventory test asserts full coverage. */
const RULE_PROBES: Record<(typeof NEW_RULES)[number], "tsx" | "py"> = {
  "shadow.exec-string-concat": "tsx",
  "shadow.sql-string-concat": "tsx",
  "shadow.sql-string-concat-python": "py",
  "shadow.dangerously-set-inner-html": "tsx",
  "shadow.path-join-user-input": "tsx",
  "shadow.pickle-loads": "py",
  "shadow.unsafe-yaml-load": "py",
  "shadow.disabled-tls-verification": "tsx",
  "shadow.disabled-tls-verification-python": "py",
  "shadow.hardcoded-credential": "tsx",
  "shadow.hardcoded-credential-python": "py",
};

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("local semgrep rules", () => {
  test("the rule file defines the existing four plus the new breadth rules", () => {
    const yaml = (
      Bun as unknown as { YAML: { parse(text: string): { rules: { id: string }[] } } }
    ).YAML.parse(readFileSync(ruleFile, "utf8"));
    const ids = yaml.rules.map((rule) => rule.id);

    expect(ids).toHaveLength(15);
    for (const id of [
      "shadow.no-eval",
      "shadow.no-new-function",
      "shadow.no-shell-true",
      "shadow.no-dynamic-exec",
      ...NEW_RULES,
    ]) {
      expect(ids).toContain(id);
    }

    // The probe inventory is plain data and never skips when semgrep is absent.
    expect(Object.keys(RULE_PROBES).sort()).toEqual([...NEW_RULES].sort());
  });

  test("a missing semgrep binary is a skip with the pinned detail", () => {
    const root = scratch();
    write(root, ".semgrep.yml", readFileSync(ruleFile, "utf8"));
    write(root, "src/clean.ts", cleanProbe);
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;

    const result = runTools({
      cwd: root,
      files: [diffFile("src/clean.ts", cleanProbe)],
      config,
      paths: { semgrep: join(root, "missing-semgrep") },
    });

    expect(result.outcomes.find((item) => item.name === "semgrep")).toMatchObject({
      status: "skipped",
      detail: "not installed (pinned 1.188.0)",
    });
  });

  semgrepTest("every new rule fires on its probe", () => {
    const semgrep = semgrepPath;
    if (semgrep === undefined) return;

    const root = scratch();
    write(root, ".semgrep.yml", readFileSync(ruleFile, "utf8"));
    write(root, "src/sinks.tsx", tsxProbe);
    write(root, "src/sinks.py", pyProbe);
    write(root, "home/.keep", "");

    // Run each probe file separately so every rule stays inside the per-tool
    // finding cap (20); the combined probe has more than 20 matches.
    const config = loadConfig({ cwd: root, home: join(root, "home") }).config;
    const results = [
      { path: "src/sinks.tsx", content: tsxProbe },
      { path: "src/sinks.py", content: pyProbe },
    ].map(({ path, content }) =>
      runTools({
        cwd: root,
        files: [diffFile(path, content)],
        config,
        env: { ...process.env, HOME: join(root, "home") },
        paths: { semgrep },
      }),
    );
    for (const result of results) {
      expect(result.outcomes.find((item) => item.name === "semgrep")?.detail).not.toContain(
        "over cap",
      );
    }

    const findings = results.flatMap((result) =>
      result.findings.filter((item) => item.rule.startsWith("semgrep/")),
    );
    const found = new Set(findings.map((item) => item.rule.replace(/^semgrep\//, "")));
    for (const id of NEW_RULES) {
      expect(found.has(id)).toBe(true);
    }

    // A secret-shaped value is a blocker; severity comes from rule metadata,
    // not from a check_id substring.
    const credential = findings.find(
      (item) => item.rule === "semgrep/shadow.hardcoded-credential" && item.path === "src/sinks.tsx",
    );
    expect(credential?.severity).toBe("blocker");
    expect(credential?.category).toBe("security");

    // Positive probes: a ghp_ token, an sk- key and a high-entropy literal.
    const jsLines = new Set(
      findings
        .filter((item) => item.rule === "semgrep/shadow.hardcoded-credential")
        .map((item) => item.line),
    );
    expect(jsLines.has(14)).toBe(true);
    expect(jsLines.has(15)).toBe(true);
    expect(jsLines.has(20)).toBe(true);
    const pyLines = new Set(
      findings
        .filter((item) => item.rule === "semgrep/shadow.hardcoded-credential-python")
        .map((item) => item.line),
    );
    expect(pyLines.has(20)).toBe(true);
    expect(pyLines.has(21)).toBe(true);

    // Negative probes: env reads, placeholders, an unanchored `tokenName`, and
    // a secret value assigned to a non-credential name must stay quiet.
    const tsxFindings = findings.filter((item) => item.path === "src/sinks.tsx");
    const pyFindings = findings.filter((item) => item.path === "src/sinks.py");
    for (const line of [16, 17, 18, 19]) {
      expect(tsxFindings.some((item) => item.line === line)).toBe(false);
    }
    for (const line of [13, 22, 23, 24, 25]) {
      expect(pyFindings.some((item) => item.line === line)).toBe(false);
    }
  }, 30_000);

  semgrepTest("a clean file produces no semgrep findings", () => {
    const semgrep = semgrepPath;
    if (semgrep === undefined) return;

    const root = scratch();
    write(root, ".semgrep.yml", readFileSync(ruleFile, "utf8"));
    write(root, "src/clean.ts", cleanProbe);
    write(root, "home/.keep", "");

    const result = runTools({
      cwd: root,
      files: [diffFile("src/clean.ts", cleanProbe)],
      config: loadConfig({ cwd: root, home: join(root, "home") }).config,
      env: { ...process.env, HOME: join(root, "home") },
      paths: { semgrep },
    });

    expect(result.findings.filter((item) => item.rule.startsWith("semgrep/"))).toEqual([]);
  }, 30_000);
});
