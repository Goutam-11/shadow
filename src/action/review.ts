import { readHead } from "../git.ts";
import type { Logger } from "../github.ts";
import { reviewLocal } from "../review.ts";
import { selectBase } from "./base.ts";
import { CheckReporter, decideConclusion, loadAnnotations, postSkippedCheck } from "./check.ts";
import {
  ActionError,
  classifyFailure,
  postFailureComment,
  updateFailureComment,
} from "./failure.ts";
import { messageOf, short, truncate } from "./helpers.ts";
import { findReviewedSha, latestMarkerComment, parsePriorFindings } from "./markers.ts";
import { publishReview } from "./publish.ts";
import { guardAgainstReview } from "./route.ts";
import type { RoutedEvent } from "./route.ts";
import type { ActionInput, ActionResult } from "./types.ts";

export async function runReview(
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
      if (headSha !== "") {
        await postSkippedCheck({
          client,
          owner,
          repo,
          headSha,
          reason: guard,
          log,
          ...(input.checkAppId === undefined ? {} : { appId: input.checkAppId }),
        });
      }
      return { code: 0, out: `skipped: ${guard}` };
    }

    const localHead = readHead(input.cwd);
    if (localHead !== headSha) {
      throw new ActionError(
        "github",
        `checkout HEAD ${localHead} is not the PR head ${headSha}; check out the PR head with fetch-depth: 0 so the marker SHA is reachable`,
      );
    }

    reporter = await CheckReporter.open(
      client,
      owner,
      repo,
      headSha,
      log,
      input.checkAppId === undefined ? {} : { appId: input.checkAppId },
    );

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
      deltaReview: delta.kind === "delta",
      prIntent: { title: pr.title, body: pr.body },
      ...(input.policyNote === undefined ? {} : { policyNote: input.policyNote }),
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

    // Every changed file was skipped and nothing carried forward from a prior
    // review: nothing reviewable, no comment (PLAN §7).
    if (review.report.diff.filesReviewed === 0 && review.report.findings.length === 0) {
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
      changedRanges: review.diagnostics.changedRanges,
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
