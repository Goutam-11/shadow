import { matchesRepoGlob } from "../git.ts";

/**
 * `review.paths`: per-path owner instructions that join the trusted
 * `<repo_instructions>` block when their glob matches a changed path. A glob
 * that matches nothing is reported back so the walkthrough can warn about it.
 */
export interface PathInstructionsResult {
  instructions: string;
  matched: string[];
  unmatched: string[];
}

export function applyPathInstructions(
  base: string,
  paths: Readonly<Record<string, { instructions: string }>>,
  changedPaths: readonly string[],
): PathInstructionsResult {
  const baseText = base.trim();
  const sections: string[] = [];
  const matched: string[] = [];
  const unmatched: string[] = [];

  for (const [glob, entry] of Object.entries(paths)) {
    const matches = changedPaths.some((path) => matchesRepoGlob(path, glob));
    if (!matches) {
      unmatched.push(glob);
      continue;
    }
    matched.push(glob);
    const text = entry.instructions.trim();
    if (text !== "") sections.push(`Path-specific instructions for ${glob}:\n${text}`);
  }

  const parts = [baseText, ...sections].filter((part) => part !== "");
  return { instructions: parts.join("\n\n"), matched, unmatched };
}
