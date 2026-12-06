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

// The probe content is deliberately one sink per line so every finding has a
// stable anchor. Keep this in sync with NEW_RULES.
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
  const tlsAgent = { rejectUnauthorized: false };
  const password = "abcdefghijklmnop";
  const apiKey = "abcdefghijklmnop";
  const token = process.env.TOKEN;
  const secret = "example-placeholder";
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
    password = "abcdefghijklmnop"
    api_key = "abcdefghijklmnop"
    token = os.environ["TOKEN"]
    secret = "example-placeholder"
    return password
`;

const cleanProbe = `export function add(left: number, right: number): number {
  return left + right;
}
`;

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
  });

  semgrepTest("every new rule fires on its probe", () => {
    const semgrep = semgrepPath;
    if (semgrep === undefined) return;

    const root = scratch();
    write(root, ".semgrep.yml", readFileSync(ruleFile, "utf8"));
    write(root, "src/sinks.tsx", tsxProbe);
    write(root, "src/sinks.py", pyProbe);
    write(root, "home/.keep", "");

    const result = runTools({
      cwd: root,
      files: [diffFile("src/sinks.tsx", tsxProbe), diffFile("src/sinks.py", pyProbe)],
      config: loadConfig({ cwd: root, home: join(root, "home") }).config,
      env: { ...process.env, HOME: join(root, "home") },
      paths: { semgrep },
    });

    const findings = result.findings.filter((item) => item.rule.startsWith("semgrep/"));
    const found = new Set(findings.map((item) => item.rule.replace(/^semgrep\//, "")));
    for (const id of NEW_RULES) {
      expect(found.has(id)).toBe(true);
    }

    // A hardcoded credential is a blocker, and the metadata category wins over
    // the old check_id heuristic.
    const credential = findings.find(
      (item) => item.rule === "semgrep/shadow.hardcoded-credential" && item.path === "src/sinks.tsx",
    );
    expect(credential?.severity).toBe("blocker");
    expect(credential?.category).toBe("security");

    // The safe code in the probe and the clean file stay quiet.
    const safeLines = findings.filter(
      (item) =>
        item.path === "src/sinks.py" &&
        (item.line === 13 || item.line === 22 || item.line === 23),
    );
    expect(safeLines).toEqual([]);
  });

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
  });
});
