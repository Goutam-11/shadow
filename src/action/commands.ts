import { askLocal, describeLocal } from "../describe.ts";
import { readHead } from "../git.ts";
import type { Logger } from "../github.ts";
import { DESCRIBE_MARKER, brandLine } from "../report.ts";
import { ActionError, classifyFailure } from "./failure.ts";
import { messageOf, truncate } from "./helpers.ts";
import type { RoutedEvent } from "./route.ts";
import type { ActionInput, ActionResult } from "./types.ts";

export async function runDescribeCommand(
  input: ActionInput,
  routed: Extract<RoutedEvent, { kind: "describe" }>,
  log: Logger,
): Promise<ActionResult> {
  const { owner, repo, number } = routed;
  try {
    const pr = await input.client.getPullRequest(owner, repo, number);
    if ((pr.labels ?? []).includes("shadow:skip")) {
      log("shadow skipped: shadow:skip label");
      return { code: 0, out: "skipped: shadow:skip label" };
    }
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

export async function runAskCommand(
  input: ActionInput,
  routed: Extract<RoutedEvent, { kind: "ask" }>,
  log: Logger,
): Promise<ActionResult> {
  const { owner, repo, number } = routed;
  try {
    const pr = await input.client.getPullRequest(owner, repo, number);
    if ((pr.labels ?? []).includes("shadow:skip")) {
      log("shadow skipped: shadow:skip label");
      return { code: 0, out: "skipped: shadow:skip label" };
    }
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
