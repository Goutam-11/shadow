import { GitError } from "../git.ts";
import { GitHubError, type GitHubClient, type IssueComment, type Logger } from "../github.ts";
import { ModelError } from "../model.ts";
import { DescribeOutputError } from "../describe.ts";
import {
  ERROR_MARKER_PREFIX,
  neutraliseMentions,
  renderFailureComment,
  renderPartialFailureComment,
  renderResolvedFailureComment,
} from "../report.ts";
import { ModelOutputError } from "../review.ts";
import { messageOf, truncate } from "./helpers.ts";
import { parseErrorMarker } from "./markers.ts";

export class ActionError extends Error {
  readonly stage: "github" | "model" | "tools";

  constructor(stage: "github" | "model" | "tools", message: string) {
    super(message);
    this.name = "ActionError";
    this.stage = stage;
  }
}

export function classifyFailure(error: unknown): { stage: "github" | "model" | "tools"; message: string } {
  // Messages are neutralised here as well as in the failure serialiser because
  // the action's check summary renders failure.message directly.
  if (error instanceof ModelError) {
    return { stage: "model", message: neutraliseMentions(error.message) };
  }
  if (error instanceof ModelOutputError || error instanceof DescribeOutputError) {
    return { stage: "model", message: neutraliseMentions(error.message) };
  }
  if (error instanceof GitHubError) {
    return { stage: "github", message: neutraliseMentions(error.message) };
  }
  if (error instanceof ActionError) {
    return { stage: error.stage, message: neutraliseMentions(error.message) };
  }
  if (error instanceof GitError) {
    return { stage: "github", message: neutraliseMentions(error.message) };
  }
  return { stage: "github", message: neutraliseMentions(messageOf(error)) };
}

export interface FailureInput {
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

export async function updateFailureComment(input: FailureInput): Promise<void> {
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

export async function postFailureComment(input: {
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
