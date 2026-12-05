import { readFileSync } from "node:fs";
import type { ShadowConfig } from "./config.ts";
import { loadConfig } from "./config.ts";
import {
  CHECK_RUN_NAME,
  GitHubError,
  createGitHubClient,
  type CheckAnnotation,
  type GitHubClient,
  type IssueComment,
  type Logger,
  type PullRequestFile,
  type PullRequestInfo,
  type ReviewComment,
  type ReviewCommentInput,
} from "./github.ts";
import { GitError, countCommits, isAncestor, readCommit, readHead } from "./git.ts";
import { askLocal, describeLocal } from "./describe.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "./model.ts";
import type { PriorFindingSummary } from "./prompt.ts";
import { reviewLocal, type ReviewDiagnostics } from "./review.ts";
import {
  DESCRIBE_MARKER,
  ERROR_MARKER_PREFIX,
  FIXED_MARKER_PREFIX,
  FINDING_MARKER_PREFIX,
  REVIEW_MARKER_PREFIX,
  brandLine,
  fixedMarker,
  renderFailureComment,
  renderInlineComment,
  renderPartialFailureComment,
  renderResolvedFailureComment,
  renderWalkthrough,
  reviewMarker,
  type Finding,
  type ReviewReport,
  type WalkthroughDelta,
} from "./report.ts";

/**
 * Event routing for CI and the shared posting pipeline. GitHub writes still
 * happen only through the typed client from `github.ts`; this module decides
 * *what* to write, never *how* to call the API.
 */

/** PLAN M5/§6: default 5, config may raise it to this hard cap. */
export const MAX_INLINE_COMMENTS = 20;
const MAX_COMMENTS_PER_REQUEST = 30;

export type RoutedEvent =
  | {
      kind: "review";
      owner: string;
      repo: string;
      number: number;
      trigger: "pull_request" | "comment";
      force: boolean;
      headSha?: string;
    }
  | { kind: "describe"; owner: string; repo: string; number: number }
  | { kind: "ask"; owner: string; repo: string; number: number; question: string }
  | { kind: "skip"; reason: string; log?: string };

export interface RouteOptions {
  skipDrafts: boolean;
}

/** Pure routing: event payload -> intent, before any write. */
export function routeEvent(eventName: string, payload: unknown, options: RouteOptions): RoutedEvent {
  const root = asRecord(payload);
  if (root === undefined) return { kind: "skip", reason: "empty event payload" };

  const repository = asRecord(root.repository);
  const fullName = stringField(repository, "full_name");
  const [owner, repo] = fullName.split("/");
  if (owner === undefined || repo === undefined || owner === "" || repo === "") {
    return { kind: "skip", reason: "event has no repository" };
  }

  if (eventName === "pull_request") {
    const action = stringField(root, "action");
    if (action !== "opened" && action !== "synchronize" && action !== "reopened") {
      return { kind: "skip", reason: `pull_request action ${action || "(none)"} is not handled` };
    }
    const sender = asRecord(root.sender);
    if (stringField(sender, "type") === "Bot") return { kind: "skip", reason: "actor is a bot" };

    const pr = asRecord(root.pull_request);
    if (pr === undefined) return { kind: "skip", reason: "event has no pull_request" };
    if (pr.draft === true && options.skipDrafts) {
      return { kind: "skip", reason: "draft PR and review.skipDrafts is true" };
    }
    if (hasSkipMarker(stringField(pr, "title")) || hasSkipMarker(stringField(pr, "body"))) {
      return { kind: "skip", reason: "[skip shadow] marker in title or body" };
    }
    if (hasSkipLabel(pr.labels)) return { kind: "skip", reason: "shadow:skip label" };

    const head = asRecord(pr.head);
    const headRepo = head === undefined ? undefined : asRecord(head.repo);
    if (stringField(headRepo, "full_name") !== "" && stringField(headRepo, "full_name") !== fullName) {
      return { kind: "skip", reason: "fork pull request (the model key must not reach forks)" };
    }

    const number = numberField(pr, "number") ?? numberField(root, "number");
    if (number === undefined) return { kind: "skip", reason: "event has no pull request number" };
    const headSha = stringField(head, "sha");
    return {
      kind: "review",
      owner,
      repo,
      number,
      trigger: "pull_request",
      force: false,
      ...(headSha === "" ? {} : { headSha }),
    };
  }

  if (eventName === "issue_comment") {
    const action = stringField(root, "action");
    if (action !== "created") return { kind: "skip", reason: `issue_comment action ${action || "(none)"} is not handled` };
    const issue = asRecord(root.issue);
    if (issue === undefined || asRecord(issue.pull_request) === undefined) {
      return { kind: "skip", reason: "comment is not on a pull request" };
    }
    const comment = asRecord(root.comment);
    const user = comment === undefined ? undefined : asRecord(comment.user);
    if (stringField(user, "type") === "Bot") return { kind: "skip", reason: "bot's own comment" };
    const body = stringField(comment, "body").trim();
    const match = /^@shadow\b\s*(.*)$/is.exec(body);
    if (match === null) return { kind: "skip", reason: "not an @shadow command" };

    const association = stringField(comment, "author_association");
    const login = stringField(user, "login");
    if (!["OWNER", "MEMBER", "COLLABORATOR"].includes(association)) {
      return {
        kind: "skip",
        reason: "command author is not authorised",
        log: `ignored command from ${login || "(unknown)"} (${association || "NONE"})`,
      };
    }

    const number = numberField(issue, "number");
    if (number === undefined) return { kind: "skip", reason: "event has no pull request number" };

    const rest = (match[1] ?? "").trim();
    const command = (rest.split(/\s+/)[0] ?? "").toLowerCase();
    if (command === "review") {
      return { kind: "review", owner, repo, number, trigger: "comment", force: true };
    }
    if (command === "describe") return { kind: "describe", owner, repo, number };
    if (command === "ask") {
      const question = rest.slice(rest.indexOf(" ") + 1).trim();
      if (question === "") return { kind: "skip", reason: "@shadow ask needs a question" };
      return { kind: "ask", owner, repo, number, question };
    }
    return { kind: "skip", reason: `unknown @shadow command: ${command || "(none)"}` };
  }

  return { kind: "skip", reason: `event ${eventName || "(none)"} is not handled` };
}

export interface ActionInput {
  cwd: string;
  eventName: string;
  payload: unknown;
  config: ShadowConfig;
  client: GitHubClient;
  modelClient: ModelClient;
  log?: Logger;
}

export interface ActionResult {
  code: number;
  out: string;
}

export async function runAction(input: ActionInput): Promise<ActionResult> {
  const log = input.log ?? (() => {});
  const routed = routeEvent(input.eventName, input.payload, {
    skipDrafts: input.config.review.skipDrafts,
  });

  if (routed.kind === "skip") {
    if (routed.log !== undefined) log(routed.log);
    log(`shadow skipped: ${routed.reason}`);
    return { code: 0, out: `skipped: ${routed.reason}` };
  }

  if (routed.kind === "describe") return await runDescribeCommand(input, routed, log);
  if (routed.kind === "ask") return await runAskCommand(input, routed, log);

  return await runReview(input, routed, log);
}

async function runDescribeCommand(
  input: ActionInput,
  routed: Extract<RoutedEvent, { kind: "describe" }>,
  log: Logger,
): Promise<ActionResult> {
  const { owner, repo, number } = routed;
  try {
    const pr = await input.client.getPullRequest(owner, repo, number);
    if (readHead(input.cwd) !== pr.headSha) {
      throw new ActionError("github", `checkout HEAD is not the PR head ${pr.headSha.slice(0, 7)}`);
    }
    if (!pr.body.includes(DESCRIBE_MARKER)) {
      await input.client.createIssueComment(
        owner,
        repo,
        number,
        `${brandLine()}\n\nThis PR body was not written by shadow (missing \`${DESCRIBE_MARKER}\`), so I did not overwrite it. Run \`shadow describe\` and replace the body once.`,
      );
      return { code: 0, out: "PR body is not shadow-owned; posted a refusal instead" };
    }

    const result = await describeLocal({
      cwd: input.cwd,
      config: input.config,
      modelClient: input.modelClient,
      baseRef: `origin/${pr.baseRef}`,
    });
    if (result.changedPaths.length === 0) {
      // The action exits 0: the command succeeded as a no-op. The CLI exits 2
      // because the requested write did not happen; both leave the body alone.
      await input.client.createIssueComment(
        owner,
        repo,
        number,
        `${brandLine()}\n\nNothing reviewable in this diff; the PR body was not changed.`,
      );
      return { code: 0, out: "nothing to describe; PR body unchanged" };
    }
    await input.client.updatePullRequestBody(owner, repo, number, result.output.body);
    return { code: 0, out: `updated the PR body for ${owner}/${repo}#${number}` };
  } catch (error) {
    const failure = classifyFailure(error);
    log(`shadow describe failed (${failure.stage}): ${failure.message}`);
    try {
      await input.client.createIssueComment(
        owner,
        repo,
        number,
        `${brandLine()}\n\n## shadow could not describe this PR\n\n> ${failure.stage}: ${truncate(failure.message, 500)}\n\nNothing was written.`,
      );
    } catch (postError) {
      log(`could not post the describe failure: ${messageOf(postError)}`);
    }
    return { code: 1, out: `describe failed (${failure.stage}): ${failure.message}` };
  }
}

async function runAskCommand(
  input: ActionInput,
  routed: Extract<RoutedEvent, { kind: "ask" }>,
  log: Logger,
): Promise<ActionResult> {
  const { owner, repo, number } = routed;
  try {
    const pr = await input.client.getPullRequest(owner, repo, number);
    if (readHead(input.cwd) !== pr.headSha) {
      throw new ActionError("github", `checkout HEAD is not the PR head ${pr.headSha.slice(0, 7)}`);
    }
    const result = await askLocal({
      cwd: input.cwd,
      config: input.config,
      modelClient: input.modelClient,
      question: routed.question,
      baseRef: `origin/${pr.baseRef}`,
    });
    await input.client.createIssueComment(
      owner,
      repo,
      number,
      `${brandLine()}\n\n${result.answer}`,
    );
    return { code: 0, out: `answered ${owner}/${repo}#${number}` };
  } catch (error) {
    const failure = classifyFailure(error);
    log(`shadow ask failed (${failure.stage}): ${failure.message}`);
    try {
      await input.client.createIssueComment(
        owner,
        repo,
        number,
        `${brandLine()}\n\n## shadow could not answer\n\n> ${failure.stage}: ${truncate(failure.message, 500)}`,
      );
    } catch (postError) {
      log(`could not post the ask failure: ${messageOf(postError)}`);
    }
    return { code: 1, out: `ask failed (${failure.stage}): ${failure.message}` };
  }
}

interface PriorFinding extends PriorFindingSummary {
  commentId: number;
}

async function runReview(
  input: ActionInput,
  routed: Extract<RoutedEvent, { kind: "review" }>,
  log: Logger,
): Promise<ActionResult> {
  const { owner, repo, number } = routed;
  const { client } = input;
  let headSha = routed.headSha ?? "";
  let reporter: CheckReporter | undefined;

  try {
    const pr = await client.getPullRequest(owner, repo, number);
    headSha = pr.headSha;

    const guard = guardAgainstReview(pr, input.config);
    if (guard !== undefined) {
      log(`shadow skipped: ${guard}`);
      return { code: 0, out: `skipped: ${guard}` };
    }

    const localHead = readHead(input.cwd);
    if (localHead !== headSha) {
      throw new ActionError(
        "github",
        `checkout HEAD ${localHead} is not the PR head ${headSha}; check out the PR head with fetch-depth: 0 so the marker SHA is reachable`,
      );
    }

    reporter = await CheckReporter.open(client, owner, repo, headSha, log);

    const issueComments = await client.listIssueComments(owner, repo, number);
    const reviewComments = await client.listReviewComments(owner, repo, number);
    const prior = parsePriorFindings(reviewComments);
    const priorWalkthrough = latestMarkerComment(issueComments)?.body;

    const { baseRef, delta } = selectBase({
      cwd: input.cwd,
      baseRef: pr.baseRef,
      headSha,
      lastSha: findReviewedSha(issueComments),
      force: routed.force,
    });
    log(
      delta.kind === "delta"
        ? `delta review: ${delta.commits ?? 0} commit(s) since ${short(delta.since ?? "")}`
        : `full review${delta.reason === "force-push" ? " after force-push" : ""}`,
    );

    const review = await reviewLocal({
      cwd: input.cwd,
      config: input.config,
      modelClient: input.modelClient,
      baseRef,
      format: "json",
      target: { mode: "pr", owner, repo, number },
      priorFindings: prior,
      prIntent: { title: pr.title, body: pr.body },
      ...(priorWalkthrough === undefined ? {} : { priorWalkthrough }),
    });

    if (review.report.target.headSha !== headSha) {
      throw new ActionError(
        "github",
        `diff head ${review.report.target.headSha} does not match PR head ${headSha}`,
      );
    }
    // The diff may start at the last reviewed SHA; the report still names the
    // PR's real base ref.
    review.report.target.baseRef = pr.baseRef;

    // Every changed file was skipped: nothing reviewable, no comment (PLAN §7).
    if (review.report.diff.filesReviewed === 0) {
      await updateFailureComment({
        client,
        owner,
        repo,
        number,
        headSha,
        existingIssueComments: issueComments,
        inlineAttempted: 0,
        inlineFailures: 0,
        log,
      });
      await reporter.complete({
        conclusion: "success",
        title: "shadow: nothing reviewable",
        summary: review.report.summary.oneLine,
        annotations: [],
      });
      return { code: 0, out: `nothing reviewable at ${short(headSha)}; no comment posted` };
    }

    const published = await publishReview({
      client,
      owner,
      repo,
      number,
      headSha,
      config: input.config,
      report: review.report,
      delta,
      existingIssueComments: issueComments,
      reviewComments,
      priorFindings: prior,
      changedPaths: review.diagnostics.changedPaths,
      log,
    });

    const decision = decideConclusion({
      report: review.report,
      diagnostics: review.diagnostics,
      inlineAttempted: published.inlineAttempted,
      inlineFailures: published.inlineFailures.length,
    });

    await updateFailureComment({
      client,
      owner,
      repo,
      number,
      headSha,
      existingIssueComments: issueComments,
      inlineAttempted: published.inlineAttempted,
      inlineFailures: published.inlineFailures.length,
      log,
    });

    const annotations = await loadAnnotations(client, owner, repo, number, review.report, log);
    await reporter.complete({
      conclusion: decision.conclusion,
      title: decision.title,
      summary: decision.summary,
      annotations,
    });

    return {
      code: 0,
      out:
        `posted review for ${owner}/${repo}#${number} at ${short(headSha)}: ${decision.title}; ` +
        `${published.inlinePosted} inline comment(s)${published.inlineFailures.length === 0 ? "" : `, ${published.inlineFailures.length} failed`}`,
    };
  } catch (error) {
    const failure = classifyFailure(error);
    log(`shadow review failed (${failure.stage}): ${failure.message}`);

    try {
      await postFailureComment({
        client,
        owner,
        repo,
        number,
        headSha: headSha === "" ? "unknown" : headSha,
        stage: failure.stage,
        message: failure.message,
        log,
      });
    } catch (postError) {
      log(`could not post the failure comment: ${messageOf(postError)}`);
    }

    if (reporter !== undefined) {
      try {
        await reporter.complete({
          conclusion: "failure",
          title: "shadow: review failed",
          summary: `shadow could not review this PR: ${failure.stage}: ${truncate(failure.message, 300)}. Nothing was checked.`,
          annotations: [],
        });
      } catch (checkError) {
        log(`could not complete the check run: ${messageOf(checkError)}`);
      }
    }

    return { code: 1, out: `review failed (${failure.stage}): ${failure.message}` };
  }
}

function guardAgainstReview(pr: PullRequestInfo, config: ShadowConfig): string | undefined {
  if (pr.state !== "open") return "pull request is not open";
  if (pr.authorType === "Bot") return "PR author is a bot";
  if (pr.draft && config.review.skipDrafts) return "draft PR and review.skipDrafts is true";
  if (hasSkipMarker(pr.title) || hasSkipMarker(pr.body)) return "[skip shadow] marker in title or body";
  return undefined;
}

interface SelectBaseInput {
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

interface PublishInput {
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

interface PublishOutcome {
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

export function decideConclusion(input: {
  report: ReviewReport;
  diagnostics: ReviewDiagnostics;
  inlineAttempted: number;
  inlineFailures: number;
}): { conclusion: "success" | "failure"; title: string; summary: string } {
  const counts = input.report.summary.counts;
  const crashed = input.diagnostics.attempted
    .filter((outcome) => outcome.status === "failed")
    .map((outcome) => outcome.name);

  if (input.diagnostics.allAttemptedFailed) {
    return {
      conclusion: "failure",
      title: "shadow: tools crashed",
      summary: `Every enabled tool crashed (${crashed.join(", ")}); nothing was machine-validated.`,
    };
  }
  if (counts.blocker > 0) {
    return {
      conclusion: "failure",
      title: `shadow: ${counts.blocker} blocker${counts.blocker === 1 ? "" : "s"}`,
      summary: input.report.summary.oneLine,
    };
  }
  if (input.inlineAttempted > 0 && input.inlineFailures === input.inlineAttempted) {
    return {
      conclusion: "failure",
      title: "shadow: posting failed",
      summary: `All ${input.inlineAttempted} inline comments failed to post; the findings are listed in the walkthrough.`,
    };
  }
  const found = (["blocker", "major", "minor", "nit"] as const)
    .filter((severity) => counts[severity] > 0)
    .map((severity) => `${counts[severity]} ${severity}${counts[severity] === 1 ? "" : "s"}`)
    .join(" · ");
  return {
    conclusion: "success",
    title: `shadow: ${found || "clean"}`,
    summary: input.report.summary.oneLine,
  };
}

async function loadAnnotations(
  client: GitHubClient,
  owner: string,
  repo: string,
  number: number,
  report: ReviewReport,
  log: Logger,
): Promise<CheckAnnotation[]> {
  let files: PullRequestFile[];
  try {
    files = await client.listPullRequestFiles(owner, repo, number);
  } catch (error) {
    log(`could not list PR files; skipping annotations: ${messageOf(error)}`);
    return [];
  }
  const headPaths = new Set(
    files.filter((file) => file.status !== "removed").map((file) => file.path),
  );
  return report.findings
    .filter((finding) => headPaths.has(finding.path))
    .map((finding) => {
      const level =
        finding.severity === "blocker" || finding.severity === "major"
          ? "failure"
          : finding.severity === "minor"
            ? "warning"
            : "notice";
      return {
        path: finding.path,
        startLine: finding.startLine ?? finding.line,
        endLine: finding.line,
        annotationLevel: level,
        title: finding.title,
        message: finding.body,
      } satisfies CheckAnnotation;
    });
}

interface FailureInput {
  client: GitHubClient;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  existingIssueComments: readonly IssueComment[];
  inlineAttempted: number;
  inlineFailures: number;
  log: Logger;
}

async function updateFailureComment(input: FailureInput): Promise<void> {
  const existing = input.existingIssueComments.find((comment) =>
    comment.body.startsWith(ERROR_MARKER_PREFIX),
  );

  if (input.inlineFailures > 0) {
    const body = renderPartialFailureComment({
      headSha: input.headSha,
      failed: input.inlineFailures,
      total: input.inlineAttempted,
    });
    if (existing === undefined) {
      await input.client.createIssueComment(input.owner, input.repo, input.number, body);
    } else {
      await input.client.updateIssueComment(input.owner, input.repo, existing.id, body);
    }
    return;
  }

  if (existing === undefined) return;
  const previousSha = parseErrorMarker(existing.body) ?? input.headSha;
  await input.client.updateIssueComment(
    input.owner,
    input.repo,
    existing.id,
    renderResolvedFailureComment({ headSha: previousSha, resolvedSha: input.headSha }),
  );
}

async function postFailureComment(input: {
  client: GitHubClient;
  owner: string;
  repo: string;
  number: number;
  headSha: string;
  stage: string;
  message: string;
  log: Logger;
}): Promise<void> {
  const comments = await input.client.listIssueComments(input.owner, input.repo, input.number);
  const existing = comments.find((comment) => comment.body.startsWith(ERROR_MARKER_PREFIX));
  const body = renderFailureComment({
    headSha: input.headSha,
    message: `${input.stage}: ${truncate(input.message, 500)}`,
  });
  if (existing === undefined) {
    await input.client.createIssueComment(input.owner, input.repo, input.number, body);
  } else {
    await input.client.updateIssueComment(input.owner, input.repo, existing.id, body);
  }
}

export interface PostLocalReviewInput {
  client: GitHubClient;
  cwd: string;
  config: ShadowConfig;
  report: ReviewReport;
  remote: { owner: string; repo: string };
  branch?: string;
  /** Already-resolved PR (the `shadow pr <n>` path). */
  pr?: PullRequestInfo;
  changedPaths: readonly string[];
  log?: Logger;
}

/** `shadow review --post`: steps 9–10 for the current branch's open PR (F4). */
export async function postLocalReview(input: PostLocalReviewInput): Promise<ActionResult> {
  const log = input.log ?? (() => {});
  const pr =
    input.pr ??
    (input.branch === undefined
      ? undefined
      : await input.client.findPullRequestForHead(
          input.remote.owner,
          input.remote.repo,
          input.branch,
        ));
  if (pr === undefined) {
    return {
      code: 2,
      out: `no open pull request${input.branch === undefined ? "" : ` for ${input.remote.owner}:${input.branch}`}; nothing was posted`,
    };
  }
  if (pr.headSha !== input.report.target.headSha) {
    return {
      code: 2,
      out:
        `local HEAD ${short(input.report.target.headSha)} is not the PR head ${short(pr.headSha)}; ` +
        "push before posting",
    };
  }

  const reporter = await CheckReporter.open(
    input.client,
    input.remote.owner,
    input.remote.repo,
    pr.headSha,
    log,
  );
  const issueComments = await input.client.listIssueComments(input.remote.owner, input.remote.repo, pr.number);
  const reviewComments = await input.client.listReviewComments(input.remote.owner, input.remote.repo, pr.number);
  const published = await publishReview({
    client: input.client,
    owner: input.remote.owner,
    repo: input.remote.repo,
    number: pr.number,
    headSha: pr.headSha,
    config: input.config,
    report: input.report,
    delta: { kind: "full", reason: "initial" },
    existingIssueComments: issueComments,
    reviewComments,
    priorFindings: parsePriorFindings(reviewComments),
    changedPaths: input.changedPaths,
    log,
  });
  const decision = decideConclusion({
    report: input.report,
    diagnostics: {
      outcomes: [],
      attempted: [],
      allAttemptedFailed: false,
      suggestionsDropped: 0,
      changedPaths: input.changedPaths ?? [],
    },
    inlineAttempted: published.inlineAttempted,
    inlineFailures: published.inlineFailures.length,
  });
  const annotations = await loadAnnotations(
    input.client,
    input.remote.owner,
    input.remote.repo,
    pr.number,
    input.report,
    log,
  );
  await reporter.complete({
    conclusion: decision.conclusion,
    title: decision.title,
    summary: decision.summary,
    annotations,
  });

  return {
    code: 0,
    out:
      `posted to ${input.remote.owner}/${input.remote.repo}#${pr.number}: ${decision.title}; ` +
      `${published.inlinePosted} inline comment(s)`,
  };
}

export function parsePriorFindings(comments: readonly ReviewComment[]): PriorFinding[] {
  const byId = new Map<string, PriorFinding>();
  for (const comment of comments) {
    if (comment.inReplyToId !== null) continue;
    const id = parseFindingMarker(comment.body);
    if (id === undefined) continue;
    const header = parseInlineHeader(comment.body);
    byId.set(id, {
      id,
      path: comment.path,
      severity: header?.severity ?? "minor",
      ...(header?.rule === undefined ? {} : { rule: header.rule }),
      title: header?.title ?? "prior finding",
      commentId: comment.id,
    });
  }
  return [...byId.values()].slice(0, 20);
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

function parseInlineHeader(body: string): { severity: PriorFindingSummary["severity"]; title: string; rule?: string } | undefined {
  const match = /^\*\*(blocker|major|minor|nit) · ([a-z]+)\*\* — (.+)$/m.exec(body);
  if (match === null) return undefined;
  return {
    severity: match[1] as PriorFindingSummary["severity"],
    title: (match[3] ?? "").trim().slice(0, 90),
  };
}

function findReviewedSha(comments: readonly IssueComment[]): string | undefined {
  const marker = latestMarkerComment(comments);
  return marker === undefined ? undefined : parseReviewMarker(marker.body);
}

/** A PR can accumulate stale marker comments; the newest one is the state. */
function latestMarkerComment(comments: readonly IssueComment[]): IssueComment | undefined {
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (comment !== undefined && parseReviewMarker(comment.body) !== undefined) return comment;
  }
  return undefined;
}

type Conclusion = "success" | "failure";

interface CheckReporterInput {
  conclusion: Conclusion;
  title: string;
  summary: string;
  annotations: readonly CheckAnnotation[];
}

/** One check run per head SHA; never a second in-progress run (issue #6). */
export class CheckReporter {
  private constructor(
    private readonly client: GitHubClient,
    private readonly owner: string,
    private readonly repo: string,
    private readonly headSha: string,
    private readonly mode: "checks" | "status",
    private readonly checkRunId: number | undefined,
    private readonly log: Logger,
  ) {}

  static async open(
    client: GitHubClient,
    owner: string,
    repo: string,
    headSha: string,
    log: Logger,
  ): Promise<CheckReporter> {
    try {
      const existing = (await client.listCheckRuns(owner, repo, headSha))
        .filter((run) => run.name === CHECK_RUN_NAME)
        .sort((left, right) => right.id - left.id)[0];

      if (existing !== undefined) {
        try {
          await client.updateCheckRun(owner, repo, existing.id, {
            status: "in_progress",
            startedAt: new Date().toISOString(),
            output: { title: "shadow: reviewing", summary: "The review started." },
          });
        } catch (error) {
          // A completed run cannot always go back to in_progress; completing it
          // later is still correct, and recreating it would leave two runs.
          log(`could not mark check run ${existing.id} in progress: ${messageOf(error)}`);
        }
        return new CheckReporter(client, owner, repo, headSha, "checks", existing.id, log);
      }

      const created = await client.createCheckRun(owner, repo, {
        name: CHECK_RUN_NAME,
        headSha,
        status: "in_progress",
        startedAt: new Date().toISOString(),
        output: { title: "shadow: reviewing", summary: "The review started." },
      });
      return new CheckReporter(client, owner, repo, headSha, "checks", created.id, log);
    } catch (error) {
      if (error instanceof GitHubError && error.isChecksUnavailable) {
        log(`checks API unavailable (${error.status}); falling back to a commit status`);
        await client.createCommitStatus(owner, repo, headSha, {
          state: "pending",
          context: CHECK_RUN_NAME,
          description: "shadow review started",
        });
        return new CheckReporter(client, owner, repo, headSha, "status", undefined, log);
      }
      throw error;
    }
  }

  async complete(input: CheckReporterInput): Promise<void> {
    if (this.mode === "status") {
      await this.client.createCommitStatus(this.owner, this.repo, this.headSha, {
        state: input.conclusion,
        context: CHECK_RUN_NAME,
        description: truncate(`${input.title}: ${input.summary}`, 140),
      });
      return;
    }
    if (this.checkRunId === undefined) return;

    for (let index = 0; index < input.annotations.length; index += 50) {
      const chunk = input.annotations.slice(index, index + 50);
      try {
        await this.client.updateCheckRun(this.owner, this.repo, this.checkRunId, {
          status: "in_progress",
          output: { title: "shadow: findings", summary: "Adding annotations.", annotations: chunk },
        });
      } catch (error) {
        this.log(`annotation chunk failed: ${messageOf(error)}`);
        break;
      }
    }

    await this.client.updateCheckRun(this.owner, this.repo, this.checkRunId, {
      status: "completed",
      conclusion: input.conclusion,
      completedAt: new Date().toISOString(),
      output: {
        title: input.title,
        summary: input.summary,
        ...(input.annotations.length === 0
          ? {}
          : { text: `${input.annotations.length} annotation(s) attached.` }),
      },
    });
  }
}

class ActionError extends Error {
  readonly stage: "github" | "model" | "tools";

  constructor(stage: "github" | "model" | "tools", message: string) {
    super(message);
    this.name = "ActionError";
    this.stage = stage;
  }
}

function classifyFailure(error: unknown): { stage: "github" | "model" | "tools"; message: string } {
  if (error instanceof ModelError) return { stage: "model", message: error.message };
  if (error instanceof GitHubError) return { stage: "github", message: error.message };
  if (error instanceof ActionError) return { stage: error.stage, message: error.message };
  if (error instanceof GitError) return { stage: "github", message: error.message };
  return { stage: "github", message: messageOf(error) };
}

function hasSkipMarker(value: string): boolean {
  return value.toLowerCase().includes("[skip shadow]");
}

function hasSkipLabel(labels: unknown): boolean {
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => asRecord(label)?.name === "shadow:skip");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(value: unknown, key: string): string {
  const record = asRecord(value);
  const field = record?.[key];
  return typeof field === "string" ? field : "";
}

function numberField(value: unknown, key: string): number | undefined {
  const record = asRecord(value);
  const field = record?.[key];
  return typeof field === "number" && Number.isInteger(field) ? field : undefined;
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<ActionResult> {
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath === undefined || eventPath === "") {
    return { code: 2, out: "GITHUB_EVENT_PATH is not set" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch (error) {
    return { code: 2, out: `cannot read the event payload: ${messageOf(error)}` };
  }

  let config: ShadowConfig;
  try {
    config = loadConfig({ cwd: process.cwd() }).config;
  } catch (error) {
    return { code: 2, out: `invalid config: ${messageOf(error)}` };
  }

  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";
  if (token === "") return { code: 2, out: "GITHUB_TOKEN is not set" };

  const client = createGitHubClient({ token, log: (line) => console.error(line) });
  const apiKey = env.OPENCODE_API_KEY ?? "";
  const modelClient: ModelClient =
    apiKey === ""
      ? {
          complete: async () => {
            throw new ModelError("OPENCODE_API_KEY is not set", 0);
          },
        }
      : createOpenCodeClient({ apiKey, model: config.model });

  return await runAction({
    cwd: process.cwd(),
    eventName,
    payload,
    config,
    client,
    modelClient,
    log: (line) => console.error(line),
  });
}

if (import.meta.main) {
  const result = await main();
  if (result.out !== "") {
    if (result.code === 0) console.log(result.out);
    else console.error(result.out);
  }
  process.exit(result.code);
}
