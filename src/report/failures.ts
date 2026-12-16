import { brandLine, errorMarker } from "./markers.ts";
import { neutraliseMentions } from "./mentions.ts";
import { shortSha } from "./text.ts";

/**
 * Failure comments (D10/D27): a failed review must never look like a clean
 * review, so each of these says plainly what did not happen.
 */
export function renderFailureComment(input: { headSha: string; message: string }): string {
  // Idempotent: classifyFailure neutralises for check summaries, while direct
  // callers of this serialiser may still pass raw model text.
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow could not review this PR",
    "",
    `> ${neutraliseMentions(input.message)}`,
    "",
    "Nothing was checked. Fix the failure and push again, or reply `@shadow review`.",
  ].join("\n");
}

export function renderResolvedFailureComment(input: {
  headSha: string;
  resolvedSha: string;
}): string {
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow recovered",
    "",
    `The previous failure was resolved by the review at \`${shortSha(input.resolvedSha)}\`.`,
  ].join("\n");
}

export function renderPartialFailureComment(input: {
  headSha: string;
  failed: number;
  total: number;
}): string {
  return [
    errorMarker(input.headSha),
    brandLine(),
    "",
    "## shadow reviewed this PR with partial posting",
    "",
    `> ${input.failed} of ${input.total} inline comments could not be posted. Nothing else is wrong; the findings are listed in the walkthrough.`,
  ].join("\n");
}
