import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface SeededRepo {
  root: string;
  cleanup: () => void;
}

function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

function copyTree(source: string, destination: string): void {
  for (const entry of readdirSync(source)) {
    cpSync(join(source, entry), join(destination, entry), { recursive: true });
  }
}

/**
 * Materialise the fixture as a throwaway git repo:
 *
 *   base/  -> committed on main, with refs/remotes/origin/main pointing at it
 *   head/  -> overlaid as uncommitted working-tree changes
 *
 * That gives the review the same shape as a local change against origin/main.
 */
export function createSeededBugRepo(parent?: string): SeededRepo {
  const root = mkdtempSync(join(parent ?? tmpdir(), "shadow-seeded-"));
  const fixture = import.meta.dir;

  copyTree(join(fixture, "base"), root);
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "shadow fixture"]);
  git(root, ["config", "user.email", "fixture@shadow.local"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "base"]);
  git(root, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  copyTree(join(fixture, "head"), root);

  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

if (import.meta.main) {
  const repo = createSeededBugRepo();
  console.log(repo.root);
}
