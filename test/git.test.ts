import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GitError, contentUnchangedSince, readDiff, readFileAtRevision } from "../src/git.ts";

const roots: string[] = [];

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-git-"));
  roots.push(root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "shadow test"]);
  git(root, ["config", "user.email", "test@shadow.local"]);
  return root;
}

function write(root: string, path: string, content: string | Uint8Array): void {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}

function commitAll(root: string): void {
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "base"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("readDiff", () => {
  test("classifies lockfile, generated, vendor, binary and ignored files", () => {
    const root = makeRepo();
    write(root, "src/app.ts", "export const value = 1;\n");
    write(root, "bun.lockb", "lockfileVersion: 1\n");
    write(root, "dist/generated.js", "export const generated = 1;\n");
    write(root, "vendor/lib.js", "module.exports = 1;\n");
    write(root, "docs/readme.md", "docs\n");
    write(root, "image.bin", new Uint8Array([0, 1, 2, 3]));
    commitAll(root);

    write(root, "src/app.ts", "export const value = 2;\n");
    write(root, "bun.lockb", "lockfileVersion: 2\n");
    write(root, "dist/generated.js", "export const generated = 2;\n");
    write(root, "vendor/lib.js", "module.exports = 2;\n");
    write(root, "docs/readme.md", "docs changed\n");
    write(root, "image.bin", new Uint8Array([0, 9, 2, 3]));

    const diff = readDiff({ cwd: root, baseRef: "origin/main", ignore: ["docs/**"] });
    const reasons = Object.fromEntries(diff.skipped.map((file) => [file.path, file.reason]));

    expect(diff.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(reasons["bun.lockb"]).toBe("lockfile");
    expect(reasons["dist/generated.js"]).toBe("generated");
    expect(reasons["vendor/lib.js"]).toBe("vendor");
    expect(reasons["image.bin"]).toBe("binary");
    expect(reasons["docs/readme.md"]).toBe("ignored");
    expect(diff.mergeBase).toBe(git(root, ["rev-parse", "HEAD"]));
    expect(diff.headSha).toBe(diff.mergeBase);
  });

  test("caps a tracked file at 500 changed lines and records the truncation", () => {
    const root = makeRepo();
    write(root, "big.ts", "export const base = 0;\n");
    commitAll(root);

    const lines = Array.from({ length: 800 }, (_, index) => `export const v${index} = ${index};`);
    write(root, "big.ts", `${lines.join("\n")}\n`);

    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const file = diff.files[0];

    expect(file?.path).toBe("big.ts");
    expect(file?.truncated).toBe(true);
    expect(file?.keptLines).toBe(500);
    expect(file?.totalLines).toBeGreaterThan(500);
    const newKept = file?.ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0);
    // The one replaced base line shares the budget: 499 new-side + 1 removed.
    expect(newKept).toBe(499);
    expect(file?.removedLines).toHaveLength(1);
    expect((newKept ?? 0) + (file?.removedLines?.length ?? 0)).toBe(500);
    expect(diff.truncated).toEqual([
      { path: "big.ts", keptLines: 500, totalLines: file?.totalLines ?? 0 },
    ]);
  });

  test("includes untracked files and caps each at 200 lines", () => {
    const root = makeRepo();
    write(root, "src/app.ts", "export const value = 1;\n");
    commitAll(root);

    write(root, "src/app.ts", "export const value = 2;\n");
    const newLines = Array.from({ length: 300 }, (_, index) => `line ${index}`);
    write(root, "src/new.ts", `${newLines.join("\n")}\n`);

    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const untracked = diff.files.find((file) => file.path === "src/new.ts");

    expect(diff.files.map((file) => file.path).sort()).toEqual(["src/app.ts", "src/new.ts"]);
    expect(untracked?.status).toBe("added");
    expect(untracked?.keptLines).toBe(200);
    expect(untracked?.totalLines).toBe(300);
    expect(diff.truncated).toContainEqual({ path: "src/new.ts", keptLines: 200, totalLines: 300 });
  });

  test("--staged reviews only the staged diff", () => {
    const root = makeRepo();
    write(root, "a.ts", "export const a = 1;\n");
    write(root, "b.ts", "export const b = 1;\n");
    commitAll(root);

    write(root, "a.ts", "export const a = 2;\n");
    git(root, ["add", "a.ts"]);
    // A dirty working tree must not replace the staged index content.
    write(root, "a.ts", "export const a = 999;\n");
    write(root, "b.ts", "export const b = 2;\n");
    write(root, "c.ts", "export const c = 1;\n");

    const diff = readDiff({ cwd: root, baseRef: "origin/main", staged: true });

    expect(diff.files.map((file) => file.path)).toEqual(["a.ts"]);
    expect(diff.files[0]?.content).toBe("export const a = 2;\n");
  });

  test("skips untracked symlinks that escape the repository", () => {
    const root = makeRepo();
    write(root, "a.ts", "export const a = 1;\n");
    commitAll(root);
    const outsideDir = mkdtempSync(join(tmpdir(), "shadow-outside-"));
    roots.push(outsideDir);
    const outside = join(outsideDir, "secret.ts");
    writeFileSync(outside, 'export const secret = "OUTSIDE";\n');
    mkdirSync(join(root, "src"), { recursive: true });
    symlinkSync(outside, join(root, "src", "escape.ts"));
    write(root, "src/inside.ts", "export const inside = 1;\n");

    const diff = readDiff({ cwd: root, baseRef: "origin/main" });

    expect(diff.files.map((file) => file.path)).toEqual(["src/inside.ts"]);
    expect(diff.files.some((file) => file.content.includes("OUTSIDE"))).toBe(false);
    expect(diff.skipped).toContainEqual({ path: "src/escape.ts", reason: "outside" });
  });

  test("skips .env files with reason env unless tracked and explicitly allowed", () => {
    const root = makeRepo();
    write(root, ".env", "SECRET=base\n");
    write(root, "src/app.ts", "export const value = 1;\n");
    commitAll(root);

    write(root, ".env", "SECRET=changed\n");
    write(root, ".env.local", "SECRET=untracked\n");
    write(root, "src/app.ts", "export const value = 2;\n");

    const skipped = readDiff({ cwd: root, baseRef: "origin/main" });
    const reasons = Object.fromEntries(
      skipped.skipped.map((file) => [file.path, file.reason]),
    );

    expect(skipped.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(reasons[".env"]).toBe("env");
    expect(reasons[".env.local"]).toBe("env");

    const allowed = readDiff({ cwd: root, baseRef: "origin/main", allowEnv: true });
    const allowedReasons = Object.fromEntries(
      allowed.skipped.map((file) => [file.path, file.reason]),
    );

    expect(allowed.files.map((file) => file.path).sort()).toEqual([".env", "src/app.ts"]);
    // Explicit allowance never pulls an untracked env file into the prompt.
    expect(allowedReasons[".env.local"]).toBe("env");
    expect(allowedReasons[".env"]).toBeUndefined();
  });

  test("a missing base ref is a GitError", () => {
    const root = makeRepo();
    write(root, "a.ts", "export const a = 1;\n");
    commitAll(root);

    expect(() => readDiff({ cwd: root, baseRef: "origin/missing" })).toThrow(GitError);
  });

  test("records old-side removed lines for a deletion-only hunk", () => {
    const root = makeRepo();
    write(
      root,
      "src/app.ts",
      [
        "export function name(user: { name: string } | null): string {",
        '  if (!user) return "unknown";',
        "  return user.name;",
        "}",
        "",
      ].join("\n"),
    );
    commitAll(root);

    write(
      root,
      "src/app.ts",
      [
        "export function name(user: { name: string } | null): string {",
        "  return user.name;",
        "}",
        "",
      ].join("\n"),
    );

    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const file = diff.files.find((entry) => entry.path === "src/app.ts");

    expect(file?.ranges).toEqual([]);
    expect(file?.removedLines).toEqual([
      {
        line: 2,
        text: '  if (!user) return "unknown";',
        afterLine: 1,
      },
    ]);
    expect(diff.truncated).toEqual([]);
  });

  test("records removed lines for a deleted file and caps them with the diff budget", () => {
    const root = makeRepo();
    const lines = Array.from({ length: 600 }, (_, index) => `line ${index + 1}`);
    write(root, "src/gone.ts", `${lines.join("\n")}\n`);
    commitAll(root);

    rmSync(join(root, "src/gone.ts"));
    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const file = diff.files.find((entry) => entry.path === "src/gone.ts");

    expect(file?.status).toBe("deleted");
    expect(file?.content).toBe("");
    expect(file?.ranges).toEqual([]);
    expect(file?.removedLines).toHaveLength(500);
    expect(file?.removedLines?.[0]).toMatchObject({ line: 1, text: "line 1" });
    expect(file?.removedLines?.[499]).toMatchObject({ line: 500, text: "line 500" });
    expect(file?.truncated).toBe(true);
    expect(diff.truncated).toEqual([{ path: "src/gone.ts", keptLines: 500, totalLines: 600 }]);
  });

  test("splits the changed-line budget between new-side and removed lines", () => {
    const root = makeRepo();
    const base = Array.from({ length: 200 }, (_, index) => `old ${index + 1}`);
    write(root, "src/mixed.ts", `${base.join("\n")}\n`);
    commitAll(root);

    const head = Array.from({ length: 400 }, (_, index) => `new ${index + 1}`);
    write(root, "src/mixed.ts", `${head.join("\n")}\n`);
    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const file = diff.files.find((entry) => entry.path === "src/mixed.ts");

    expect(file?.additions).toBe(400);
    expect(file?.deletions).toBe(200);
    expect(file?.keptLines).toBe(500);
    expect(file?.totalLines).toBe(600);
    expect(file?.truncated).toBe(true);
    // 400 additions and 200 removals share the 500-line budget proportionally:
    // 333 new-side + 167 removed, so the deletion is not starved out.
    const newKept = file?.ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0);
    expect(newKept).toBe(333);
    expect(file?.removedLines).toHaveLength(167);
    expect((newKept ?? 0) + (file?.removedLines?.length ?? 0)).toBe(500);
    expect(file?.removedLines?.[0]).toMatchObject({ line: 1, text: "old 1" });
  });

  test("keeps every removed line when additions dominate the budget", () => {
    const root = makeRepo();
    write(
      root,
      "src/rewrite.ts",
      `${Array.from({ length: 5 }, (_, index) => `old ${index + 1}`).join("\n")}\n`,
    );
    commitAll(root);

    write(
      root,
      "src/rewrite.ts",
      `${Array.from({ length: 1000 }, (_, index) => `new ${index + 1}`).join("\n")}\n`,
    );
    const diff = readDiff({ cwd: root, baseRef: "origin/main" });
    const file = diff.files.find((entry) => entry.path === "src/rewrite.ts");
    const newKept = file?.ranges.reduce((sum, range) => sum + (range.end - range.start + 1), 0);

    expect(file?.additions).toBe(1000);
    expect(file?.deletions).toBe(5);
    expect(file?.keptLines).toBe(500);
    expect(file?.truncated).toBe(true);
    expect(file?.removedLines).toHaveLength(5);
    expect(file?.removedLines?.[4]).toMatchObject({ line: 5, text: "old 5" });
    expect(newKept).toBe(495);
    expect((newKept ?? 0) + (file?.removedLines?.length ?? 0)).toBe(500);
  });

  test("spends most of a removal-heavy budget on removals and can empty newBudget", () => {
    const root = makeRepo();
    write(
      root,
      "src/replaced.ts",
      `${Array.from({ length: 600 }, (_, index) => `old ${index + 1}`).join("\n")}\n`,
    );
    write(
      root,
      "src/shrunk.ts",
      `${Array.from({ length: 1000 }, (_, index) => `old ${index + 1}`).join("\n")}\n`,
    );
    commitAll(root);

    write(
      root,
      "src/replaced.ts",
      `${Array.from({ length: 100 }, (_, index) => `new ${index + 1}`).join("\n")}\n`,
    );
    write(root, "src/shrunk.ts", "new 1\n");
    const diff = readDiff({ cwd: root, baseRef: "origin/main" });

    const replaced = diff.files.find((entry) => entry.path === "src/replaced.ts");
    const replacedNew = replaced?.ranges.reduce(
      (sum, range) => sum + (range.end - range.start + 1),
      0,
    );
    expect(replaced?.removedLines).toHaveLength(429);
    expect(replacedNew).toBe(71);
    expect((replacedNew ?? 0) + (replaced?.removedLines?.length ?? 0)).toBe(500);

    const shrunk = diff.files.find((entry) => entry.path === "src/shrunk.ts");
    const shrunkNew = shrunk?.ranges.reduce(
      (sum, range) => sum + (range.end - range.start + 1),
      0,
    );
    expect(shrunk?.removedLines).toHaveLength(500);
    expect(shrunkNew).toBe(0);
    expect(shrunk?.truncated).toBe(true);
  });
});

describe("readFileAtRevision", () => {
  test("reads the file at a commit without using the working tree", () => {
    const root = makeRepo();
    write(root, ".review.yml", "review:\n  instructions: base policy\n");
    commitAll(root);
    const base = git(root, ["rev-parse", "HEAD"]);
    write(root, ".review.yml", "review:\n  instructions: head policy\n");
    commitAll(root);

    expect(readFileAtRevision(root, base, ".review.yml")).toBe(
      "review:\n  instructions: base policy\n",
    );
    expect(readFileAtRevision(root, "HEAD", ".review.yml")).toBe(
      "review:\n  instructions: head policy\n",
    );
    expect(readFileAtRevision(root, base, "missing.yml")).toBeUndefined();
    expect(readFileAtRevision(root, base, "../escape.yml")).toBeUndefined();
    expect(() => readFileAtRevision(root, "deadbeef", ".review.yml")).toThrow(GitError);
  });
});

describe("contentUnchangedSince", () => {
  test("is true while the working-tree content matches the recorded commit", () => {
    const root = makeRepo();
    write(root, "src/app.ts", "export const value = 1;\n");
    commitAll(root);
    const sha = git(root, ["rev-parse", "HEAD"]);

    expect(contentUnchangedSince(root, "src/app.ts", sha)).toBe(true);
    expect(contentUnchangedSince(root, "src/app.ts", sha.slice(0, 7))).toBe(true);
  });

  test("is false after the path changes, including uncommitted changes", () => {
    const root = makeRepo();
    write(root, "src/app.ts", "export const value = 1;\n");
    commitAll(root);
    const sha = git(root, ["rev-parse", "HEAD"]);

    write(root, "src/app.ts", "export const value = 2;\n");

    expect(contentUnchangedSince(root, "src/app.ts", sha)).toBe(false);
  });

  test("is false for an unknown sha or a path that did not exist at sha", () => {
    const root = makeRepo();
    write(root, "src/app.ts", "export const value = 1;\n");
    commitAll(root);
    const sha = git(root, ["rev-parse", "HEAD"]);

    expect(contentUnchangedSince(root, "src/app.ts", "deadbeef")).toBe(false);
    expect(contentUnchangedSince(root, "src/new.ts", sha)).toBe(false);

    write(root, "src/new.ts", "export const fresh = true;\n");
    expect(contentUnchangedSince(root, "src/new.ts", sha)).toBe(false);
  });
});

describe("contentUnchangedSince path handling", () => {
  test("accepts colon and leading-dash names, rejects repo escapes", () => {
    const root = makeRepo();
    write(root, "src/odd:name.ts", "export const odd = 1;\n");
    write(root, "-dash.ts", "export const dash = 1;\n");
    commitAll(root);
    const sha = git(root, ["rev-parse", "HEAD"]);

    expect(contentUnchangedSince(root, "src/odd:name.ts", sha)).toBe(true);
    expect(contentUnchangedSince(root, "-dash.ts", sha)).toBe(true);
    expect(contentUnchangedSince(root, "../escape.ts", sha)).toBe(false);
    expect(contentUnchangedSince(root, "/etc/passwd", sha)).toBe(false);
  });
});
