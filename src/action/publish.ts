import type { ShadowConfig } from "../config.ts";
import type {
  GitHubClient,
  IssueComment,
  Logger,
  ReviewComment,
  ReviewCommentInput,
} from "../github.ts";
import {
  FIXED_MARKER_PREFIX,
  fixedMarker,
  renderInlineComment,
  renderWalkthrough,
  reviewMarker,
  type Finding,
  type ReviewReport,
  type WalkthroughDelta,
} from "../report.ts";
import { messageOf, short } from "./helpers.ts";
import { latestMarkerComment, parseFindingMarker } from "./markers.ts";
import type { PriorFinding } from "./types.ts";

/** PLAN M5/§6: default 5, config may raise it to this hard cap. */
export const MAX_INLINE_COMMENTS = 20;
const MAX_COMMENTS_PER_REQUEST = 30;

export interface PublishInput {
  client: GitHubClient;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  config: ShadowConfig;
  report: ReviewReport;
  delta: WalkthroughDelta;
  existingIssueComments: readonly IssueComment[];
  reviewComments: readonly ReviewComment[];
  priorFindings: readonly PriorFinding[];
  /** Paths in the current diff; prior findings elsewhere are not "fixed". */
  changedPaths: readonly string[];
  log: Logger;
}

export interface PublishOutcome {
  walkthroughCommentId: number;
  inlineAttempted: number;
  inlinePosted: number;
  inlineFailures: Finding[];
  vanishedReplied: number;
}

export async function publishReview(input: PublishInput): Promise<PublishOutcome> {
  const inlineCap = Math.max(
    0,
    Math.min(input.config.budget.maxInlineComments, MAX_INLINE_COMMENTS),
  );
  // PLAN §6: inline is for blockers and for majors that can be applied as a
  // suggestion. Everything else (minors, nits, prose-only majors) is noise on
  // the diff and belongs in the walkthrough's collapsed findings section.
  const candidates = input.report.findings.filter(
    (finding) =>
      finding.severity === "blocker" ||
      (finding.severity === "major" && finding.suggestion !== undefined),
  );
  const inlineFindings = candidates.slice(0, inlineCap);
  const inlineIds = new Set(inlineFindings.map((finding) => finding.id));
  const extraFindings = input.report.findings.filter((finding) => !inlineIds.has(finding.id));

  const postedIds = new Set(
    input.reviewComments
      .map((comment) => parseFindingMarker(comment.body))
      .filter((id): id is string => id !== undefined),
  );
  const pending = inlineFindings.filter((finding) => !postedIds.has(finding.id));
  const failures: Finding[] = [];
  let posted = 0;

  // Never a zero step: with inlineCap=0 the pending list is empty, but the
  // loop must still be structurally safe (and the findings go to the walkthrough).
  const chunkSize = Math.min(MAX_COMMENTS_PER_REQUEST, Math.max(1, inlineCap));
  for (let index = 0; index < pending.length; index += chunkSize) {
    const chunk = pending.slice(index, index + chunkSize);
    try {
      await input.client.createReview(input.owner, input.repo, input.number, {
        commitId: input.headSha,
        body: "",
        comments: chunk.map(toReviewComment),
      });
      // A 2xx review is atomic: every comment in the batch was created. Only
      // a failed batch needs the re-read/per-comment fallback below.
      for (const finding of chunk) postedIds.add(finding.id);
      posted += chunk.length;
    } catch (error) {
      input.log(`inline review batch failed (${messageOf(error)}); retrying comment-by-comment`);
      // A failed batch may still have created some comments; re-read before the
      // fallback so the retry does not duplicate what is already on the PR.
      try {
        const current = await input.client.listReviewComments(input.owner, input.repo, input.number);
        for (const comment of current) {
          const id = parseFindingMarker(comment.body);
          if (id !== undefined) postedIds.add(id);
        }
      } catch (relistError) {
        input.log(`could not re-read review comments: ${messageOf(relistError)}`);
      }

      for (const finding of chunk) {
        if (postedIds.has(finding.id)) continue;
        try {
          await input.client.createReviewComment(input.owner, input.repo, input.number, {
            commitId: input.headSha,
            ...toReviewComment(finding),
          });
          postedIds.add(finding.id);
          posted += 1;
        } catch (commentError) {
          input.log(
            `inline comment failed for ${finding.path}:${finding.line} (${finding.id}): ${messageOf(commentError)}`,
          );
          failures.push(finding);
        }
      }
    }
  }

  const walkthroughBody = renderWalkthrough(input.report, {
    marker: reviewMarker(input.headSha),
    delta: input.delta,
    ...(failures.length === 0 ? {} : { inlineFailures: failures }),
    ...(extraFindings.length === 0 ? {} : { extraFindings }),
  });

  const markerComment = latestMarkerComment(input.existingIssueComments);
  const walkthroughCommentId =
    markerComment === undefined
      ? (await input.client.createIssueComment(input.owner, input.repo, input.number, walkthroughBody)).id
      : (
          await input.client.updateIssueComment(
            input.owner,
            input.repo,
            markerComment.id,
            walkthroughBody,
          )
        ).id;

  const vanishedReplied = await replyToVanishedFindings(input);

  return {
    walkthroughCommentId,
    inlineAttempted: inlineFindings.length,
    inlinePosted: posted,
    inlineFailures: failures,
    vanishedReplied,
  };
}

async function replyToVanishedFindings(input: PublishInput): Promise<number> {
  if (input.priorFindings.length === 0) return 0;
  const currentIds = new Set(input.report.findings.map((finding) => finding.id));
  const changedPaths = new Set(input.changedPaths);
  let replies = 0;

  for (const prior of input.priorFindings) {
    if (currentIds.has(prior.id)) continue;
    // A delta review only sees the fix commit. A finding in a file this commit
    // did not touch was not re-checked, so it is not "fixed". An empty set
    // (unknown diff) therefore claims nothing.
    if (!changedPaths.has(prior.path)) continue;
    // A deleted file cannot be "fixed in <sha>"; it is simply gone.
    const exists = await input.client.fileExistsAtRef(input.owner, input.repo, prior.path, input.headSha);
    if (!exists) continue;
    const alreadyReplied = input.reviewComments.some(
      (comment) =>
        comment.inReplyToId === prior.commentId && comment.body.includes(FIXED_MARKER_PREFIX),
    );
    if (alreadyReplied) continue;

    try {
      await input.client.replyToReviewComment(
        input.owner,
        input.repo,
        input.number,
        prior.commentId,
        `Fixed in \`${short(input.headSha)}\`.\n\n${fixedMarker(input.headSha)}`,
      );
      replies += 1;
    } catch (error) {
      input.log(`could not reply to finding ${prior.id}: ${messageOf(error)}`);
    }
  }
  return replies;
}

function toReviewComment(finding: Finding): ReviewCommentInput {
  // A suggestion replaces `suggestion.startLine..line`; the comment must be
  // anchored to that same range or GitHub applies it to only one line.
  const end = finding.suggestion?.line ?? finding.line;
  const rawStart = finding.suggestion?.startLine ?? finding.startLine;
  const startLine = rawStart !== undefined && rawStart < end ? rawStart : undefined;
  return {
    path: finding.path,
    line: end,
    side: "RIGHT",
    ...(startLine === undefined ? {} : { startLine, startSide: "RIGHT" }),
    body: renderInlineComment(finding),
  };
}
