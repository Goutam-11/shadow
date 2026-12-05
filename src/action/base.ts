import { countCommits, isAncestor, readCommit } from "../git.ts";
import type { WalkthroughDelta } from "../report.ts";

export interface SelectBaseInput {
  cwd: string;
  baseRef: string;
  headSha: string;
  lastSha: string | undefined;
  force: boolean;
}

export function selectBase(input: SelectBaseInput): {
  baseRef: string;
  delta: WalkthroughDelta;
} {
  const origin = `origin/${input.baseRef}`;
  if (input.lastSha === undefined) {
    return { baseRef: origin, delta: { kind: "full", reason: "initial" } };
  }
  if (input.force) {
    return { baseRef: origin, delta: { kind: "full", reason: "rerun", since: input.lastSha } };
  }
  if (input.lastSha === input.headSha) {
    return { baseRef: origin, delta: { kind: "full", reason: "rerun", since: input.lastSha } };
  }
  const known = readCommit(input.cwd, input.lastSha) !== undefined;
  if (known && isAncestor(input.cwd, input.lastSha, input.headSha)) {
    return {
      baseRef: input.lastSha,
      delta: {
        kind: "delta",
        commits: countCommits(input.cwd, input.lastSha, input.headSha),
        since: input.lastSha,
      },
    };
  }
  // Force-push (or a shallow clone): the marker SHA is unreachable, so the
  // delta cannot be trusted. Review merge-base..HEAD and say so (issue #8).
  return { baseRef: origin, delta: { kind: "full", reason: "force-push", since: input.lastSha } };
}
