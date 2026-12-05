import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSeededBugRepo } from "../fixtures/seeded-bug/setup.ts";

export function git(root: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout.trim();
}

export function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-phase3-"));
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.name", "shadow test"]);
  git(root, ["config", "user.email", "test@shadow.local"]);
  return root;
}

export function commitAll(root: string, message = "commit"): string {
  git(root, ["add", "-A"]);
  git(root, ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

export interface CommittedFixtureRepo {
  root: string;
  branch: string;
  baseSha: string;
  headSha: string;
  cleanup: () => void;
}

/**
 * The seeded-bug fixture with the head overlaid as a real commit. The action
 * requires HEAD to equal the PR head, which the working-tree fixture cannot do.
 */
export function createCommittedFixtureRepo(): CommittedFixtureRepo {
  const fixture = createSeededBugRepo();
  const branch = "feat/phase-3-test";
  git(fixture.root, ["checkout", "-q", "-b", branch]);
  const headSha = commitAll(fixture.root, "head");
  git(fixture.root, ["remote", "add", "origin", "https://github.com/Goutam-11/shadow.git"]);
  const baseSha = git(fixture.root, ["rev-parse", "origin/main"]);
  return {
    root: fixture.root,
    branch,
    baseSha,
    headSha,
    cleanup: () => {
      fixture.cleanup();
      rmSync(fixture.root, { recursive: true, force: true });
    },
  };
}
