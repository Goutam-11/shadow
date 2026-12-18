import {
  GitHubError,
  type CheckRunApp,
  type CheckRunInfo,
  type CommitStatusState,
  type CreateCheckRunInput,
  type CreateReviewInput,
  type GitHubClient,
  type IssueComment,
  type PullRequestFile,
  type PullRequestInfo,
  type ReviewComment,
  type ReviewCommentInput,
  type UpdateCheckRunInput,
} from "../../src/github.ts";

export type ReviewBatchBehavior = "ok" | "422" | "partial";

export interface FakeGitHubOptions {
  pr: PullRequestInfo;
  files?: readonly PullRequestFile[];
  issueComments?: readonly IssueComment[];
  reviewComments?: readonly ReviewComment[];
  checkRuns?: readonly CheckRunInfo[];
  /** Batch behaviors by call index; anything past the list is "ok". */
  reviewPlan?: readonly ReviewBatchBehavior[];
  /** With "partial", how many comments land before the 422. */
  partialCount?: number;
  /** Paths whose individual comment creation fails with 422. */
  commentFailures?: readonly string[];
  /** Throw 403 from check-run creation, as a token without checks:write does. */
  checksUnavailable?: boolean;
  /** App that owns check runs this fake creates; foreign-owned runs reject PATCH. */
  app?: CheckRunApp;
  fileExists?: (path: string, ref: string) => boolean;
}

/**
 * In-memory GitHub. It implements the same interface the action consumes, so
 * the tests exercise the real posting logic without network.
 */
export class FakeGitHub implements GitHubClient {
  readonly pr: PullRequestInfo;
  private readonly files: PullRequestFile[];
  private readonly reviewPlan: readonly ReviewBatchBehavior[];
  private readonly partialCount: number;
  private readonly commentFailures: Set<string>;
  private readonly checksUnavailable: boolean;
  private readonly app: CheckRunApp | undefined;
  private readonly fileExistsPredicate: (path: string, ref: string) => boolean;

  issueComments: IssueComment[];
  reviewComments: ReviewComment[];
  checkRuns: CheckRunInfo[];
  commitStatuses: Array<{ sha: string; state: CommitStatusState; context: string; description: string }> = [];
  reviewCalls: ReviewCommentInput[][] = [];
  replies: Array<{ commentId: number; body: string }> = [];
  checkRunCreates = 0;
  checkRunUpdates: Array<{ id: number; input: UpdateCheckRunInput }> = [];
  updateIssueCommentCalls = 0;
  pullRequestBodyUpdates = 0;

  private nextCommentId = 1_000;

  constructor(options: FakeGitHubOptions) {
    this.pr = options.pr;
    this.files = [...(options.files ?? [])];
    this.issueComments = [...(options.issueComments ?? [])];
    this.reviewComments = [...(options.reviewComments ?? [])];
    this.checkRuns = [...(options.checkRuns ?? [])];
    this.reviewPlan = options.reviewPlan ?? [];
    this.partialCount = options.partialCount ?? 1;
    this.commentFailures = new Set(options.commentFailures ?? []);
    this.checksUnavailable = options.checksUnavailable ?? false;
    this.app = options.app;
    this.fileExistsPredicate = options.fileExists ?? (() => true);
  }

  async getPullRequest(): Promise<PullRequestInfo> {
    return { ...this.pr };
  }

  async findPullRequestForHead(
    _owner: string,
    _repo: string,
    branch: string,
  ): Promise<PullRequestInfo | undefined> {
    return branch === this.pr.headRef ? { ...this.pr } : undefined;
  }

  async listIssueComments(): Promise<IssueComment[]> {
    return this.issueComments.map((comment) => ({ ...comment }));
  }

  async createIssueComment(_owner: string, _repo: string, _number: number, body: string): Promise<IssueComment> {
    const comment: IssueComment = {
      id: this.nextCommentId++,
      body,
      authorLogin: "github-actions[bot]",
      authorType: "Bot",
    };
    this.issueComments.push(comment);
    return { ...comment };
  }

  async updateIssueComment(
    _owner: string,
    _repo: string,
    commentId: number,
    body: string,
  ): Promise<IssueComment> {
    this.updateIssueCommentCalls += 1;
    const index = this.issueComments.findIndex((comment) => comment.id === commentId);
    const current = this.issueComments[index];
    if (index < 0 || current === undefined) {
      throw new GitHubError({ status: 404, method: "PATCH", path: "comment", body: "missing" });
    }
    const updated: IssueComment = { ...current, body };
    this.issueComments[index] = updated;
    return { ...updated };
  }

  async deleteIssueComment(): Promise<void> {
    // Not needed by phase 3; implemented for the interface.
    throw new GitHubError({ status: 405, method: "DELETE", path: "comment", body: "not used" });
  }

  async updatePullRequestBody(
    _owner: string,
    _repo: string,
    _number: number,
    body: string,
  ): Promise<void> {
    this.pullRequestBodyUpdates += 1;
    this.pr.body = body;
  }

  async listReviewComments(): Promise<ReviewComment[]> {
    return this.reviewComments.map((comment) => ({ ...comment }));
  }

  async createReview(_owner: string, _repo: string, _number: number, input: CreateReviewInput): Promise<{ id: number }> {
    const index = this.reviewCalls.length;
    this.reviewCalls.push(input.comments.map((comment) => ({ ...comment })));
    const behavior = this.reviewPlan[index] ?? "ok";
    if (behavior === "422") {
      throw new GitHubError({ status: 422, method: "POST", path: "reviews", body: "unprocessable" });
    }
    const accepted = behavior === "partial" ? input.comments.slice(0, this.partialCount) : input.comments;
    for (const comment of accepted) this.addReviewComment(comment, input.commitId);
    if (behavior === "partial") {
      throw new GitHubError({ status: 422, method: "POST", path: "reviews", body: "unprocessable" });
    }
    return { id: index + 1 };
  }

  async createReviewComment(
    _owner: string,
    _repo: string,
    _number: number,
    input: ReviewCommentInput & { commitId: string },
  ): Promise<ReviewComment> {
    if (this.commentFailures.has(input.path)) {
      throw new GitHubError({ status: 422, method: "POST", path: "comments", body: "bad anchor" });
    }
    return this.addReviewComment(input, input.commitId);
  }

  async replyToReviewComment(
    _owner: string,
    _repo: string,
    _number: number,
    commentId: number,
    body: string,
  ): Promise<ReviewComment> {
    this.replies.push({ commentId, body });
    const comment: ReviewComment = {
      id: this.nextCommentId++,
      path: this.reviewComments.find((item) => item.id === commentId)?.path ?? "",
      line: null,
      body,
      commitId: this.pr.headSha,
      inReplyToId: commentId,
      authorLogin: "github-actions[bot]",
      authorType: "Bot",
    };
    this.reviewComments.push(comment);
    return { ...comment };
  }

  async listPullRequestFiles(): Promise<PullRequestFile[]> {
    return this.files.map((file) => ({ ...file }));
  }

  async fileExistsAtRef(_owner: string, _repo: string, path: string, ref: string): Promise<boolean> {
    return this.fileExistsPredicate(path, ref);
  }

  async listCheckRuns(): Promise<CheckRunInfo[]> {
    return this.checkRuns.map((run) => ({ ...run }));
  }

  async createCheckRun(_owner: string, _repo: string, input: CreateCheckRunInput): Promise<CheckRunInfo> {
    if (this.checksUnavailable) {
      throw new GitHubError({ status: 403, method: "POST", path: "check-runs", body: "Resource not accessible by integration" });
    }
    this.checkRunCreates += 1;
    const run: CheckRunInfo = {
      id: 5_000 + this.checkRunCreates,
      name: input.name,
      status: input.status,
      conclusion: input.conclusion ?? null,
      headSha: input.headSha,
      app: this.app ?? null,
    };
    this.checkRuns.push(run);
    return { ...run };
  }

  async updateCheckRun(
    _owner: string,
    _repo: string,
    id: number,
    input: UpdateCheckRunInput,
  ): Promise<CheckRunInfo> {
    const index = this.checkRuns.findIndex((run) => run.id === id);
    const current = this.checkRuns[index];
    if (index < 0 || current === undefined) {
      throw new GitHubError({ status: 404, method: "PATCH", path: "check-runs", body: "missing" });
    }
    if (this.app !== undefined && current.app && current.app.id !== this.app.id) {
      throw new GitHubError({
        status: 403,
        method: "PATCH",
        path: "check-runs",
        body: "Only the GitHub App that created this check run can modify it",
      });
    }
    this.checkRunUpdates.push({ id, input });
    const updated: CheckRunInfo = {
      ...current,
      status: input.status ?? current.status,
      conclusion: input.conclusion ?? current.conclusion,
    };
    this.checkRuns[index] = updated;
    return { ...updated };
  }

  async createCommitStatus(
    _owner: string,
    _repo: string,
    sha: string,
    input: { state: CommitStatusState; context: string; description: string; targetUrl?: string },
  ): Promise<void> {
    this.commitStatuses.push({
      sha,
      state: input.state,
      context: input.context,
      description: input.description,
    });
  }

  annotationCounts(): number[] {
    return this.checkRunUpdates
      .map((update) => update.input.output?.annotations?.length ?? 0)
      .filter((count) => count > 0);
  }

  private addReviewComment(input: ReviewCommentInput, commitId: string): ReviewComment {
    const comment: ReviewComment = {
      id: this.nextCommentId++,
      path: input.path,
      line: input.line,
      body: input.body,
      commitId,
      inReplyToId: null,
      authorLogin: "github-actions[bot]",
      authorType: "Bot",
    };
    this.reviewComments.push(comment);
    return { ...comment };
  }
}
