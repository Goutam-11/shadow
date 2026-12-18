import type { IssueComment, ReviewComment } from "../github.ts";
import type { PriorFindingSummary } from "../prompt.ts";
import type { Category } from "../report.ts";
import {
  ERROR_MARKER_PREFIX,
  FINDING_MARKER_PREFIX,
  REVIEW_MARKER_PREFIX,
} from "../report.ts";
import type { PriorFinding } from "./types.ts";

export function parsePriorFindings(comments: readonly ReviewComment[]): PriorFinding[] {
  const byId = new Map<string, PriorFinding>();
  for (const comment of comments) {
    if (comment.inReplyToId !== null) continue;
    const id = parseFindingMarker(comment.body);
    if (id === undefined) continue;
    const header = parseInlineHeader(comment.body);
    // Re-seeing an id moves it to the newest end, so the bounded slice below
    // keeps the newest findings rather than the oldest.
    byId.delete(id);
    byId.set(id, {
      id,
      path: comment.path,
      severity: header?.severity ?? "minor",
      title: header?.title ?? "prior finding",
      commentId: comment.id,
      line: comment.line,
      ...(header?.category === undefined ? {} : { category: header.category }),
    });
  }
  const prior = [...byId.values()];
  return prior.slice(Math.max(0, prior.length - 20));
}

export function parseReviewMarker(body: string): string | undefined {
  return parseMarkerSuffix(body, REVIEW_MARKER_PREFIX);
}

export function parseErrorMarker(body: string): string | undefined {
  return parseMarkerSuffix(body, ERROR_MARKER_PREFIX);
}

export function parseFindingMarker(body: string): string | undefined {
  const match = new RegExp(`${escapeRegExp(FINDING_MARKER_PREFIX)}([0-9a-f]{8}) -->`).exec(body);
  return match?.[1];
}

function parseMarkerSuffix(body: string, prefix: string): string | undefined {
  const index = body.indexOf(prefix);
  if (index < 0) return undefined;
  const match = /^([0-9a-f]{40}) -->/.exec(body.slice(index + prefix.length));
  return match?.[1];
}

function parseInlineHeader(
  body: string,
): { severity: PriorFindingSummary["severity"]; category: Category | undefined; title: string } | undefined {
  const match = /^\*\*(blocker|major|minor|nit) · ([a-z]+)\*\* — (.+)$/m.exec(body);
  if (match === null) return undefined;
  const category = match[2];
  return {
    severity: match[1] as PriorFindingSummary["severity"],
    title: (match[3] ?? "").trim().slice(0, 90),
    category:
      category === "bug" ||
      category === "security" ||
      category === "perf" ||
      category === "maintainability" ||
      category === "style" ||
      category === "docs" ||
      category === "test"
        ? category
        : undefined,
  };
}

export function findReviewedSha(comments: readonly IssueComment[]): string | undefined {
  const marker = latestMarkerComment(comments);
  return marker === undefined ? undefined : parseReviewMarker(marker.body);
}

/** A PR can accumulate stale marker comments; the newest one is the state. */
export function latestMarkerComment(comments: readonly IssueComment[]): IssueComment | undefined {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment !== undefined && parseReviewMarker(comment.body) !== undefined) return comment;
  }
  return undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
