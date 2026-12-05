import type { ShadowConfig } from "../config.ts";
import type { GitHubClient, Logger, PullRequestInfo } from "../github.ts";
import type { ReviewReport } from "../report.ts";
import type { ReviewDiagnostics } from "../review.ts";
import { CheckReporter, decideConclusion, loadAnnotations } from "./check.ts";
import { short } from "./helpers.ts";
import { parsePriorFindings } from "./markers.ts";
import { publishReview } from "./publish.ts";
import type { ActionResult } from "./types.ts";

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
  /** Tool outcomes from the local review; a crashed tool must fail the check. */
  diagnostics?: ReviewDiagnostics;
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
    diagnostics: input.diagnostics ?? {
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
