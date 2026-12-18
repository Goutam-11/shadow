/**
 * Public contract of the GitHub REST client: constants, request/response types
 * and the client interface. Nothing here performs I/O.
 */

export const GITHUB_API_VERSION = "2026-03-10";
export const CHECK_RUN_NAME = "shadow";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type Logger = (line: string) => void;

export type GitHubAuthorType = "Bot" | "User" | "Organization";

export interface PullRequestInfo {
  owner: string;
  repo: string;
  number: number;
  state: "open" | "closed";
  draft: boolean;
  title: string;
  body: string;
  headSha: string;
  headRef: string;
  headRepoFullName: string;
  baseRef: string;
  baseSha: string;
  authorLogin: string;
  authorType: GitHubAuthorType;
  /** Label names on the PR, e.g. `shadow:skip`. */
  labels?: string[];
}

export interface IssueComment {
  id: number;
  body: string;
  authorLogin: string;
  authorType: GitHubAuthorType;
}

export interface ReviewComment {
  id: number;
  path: string;
  line: number | null;
  body: string;
  commitId: string | null;
  inReplyToId: number | null;
  authorLogin: string;
  authorType: GitHubAuthorType;
}

export type PullRequestFileStatus =
  | "added"
  | "modified"
  | "removed"
  | "renamed"
  | "copied"
  | "changed"
  | "unchanged";

export interface PullRequestFile {
  path: string;
  status: PullRequestFileStatus;
}

export interface ReviewCommentInput {
  path: string;
  line: number;
  side: "RIGHT";
  startLine?: number;
  startSide?: "RIGHT";
  body: string;
}

export interface CreateReviewInput {
  commitId: string;
  body: string;
  comments: readonly ReviewCommentInput[];
}

export interface CheckRunInfo {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  headSha: string;
  /** App that owns the run; only it may PATCH the check run. */
  app?: CheckRunApp | null;
}

export interface CheckRunApp {
  id: number;
  slug?: string;
  name?: string;
}

export type AnnotationLevel = "notice" | "warning" | "failure";

export interface CheckAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  annotationLevel: AnnotationLevel;
  message: string;
  title?: string;
}

export interface CheckOutput {
  title: string;
  summary: string;
  text?: string;
  annotations?: readonly CheckAnnotation[];
}

export interface CreateCheckRunInput {
  name: string;
  headSha: string;
  status: "queued" | "in_progress" | "completed";
  startedAt?: string;
  completedAt?: string;
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required" | "skipped";
  output?: CheckOutput;
}

export interface UpdateCheckRunInput {
  status?: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled" | "timed_out" | "action_required" | "skipped";
  startedAt?: string;
  completedAt?: string;
  output?: CheckOutput;
}

export type CommitStatusState = "pending" | "success" | "failure" | "error";

export interface GitHubClient {
  getPullRequest(owner: string, repo: string, number: number): Promise<PullRequestInfo>;
  findPullRequestForHead(owner: string, repo: string, branch: string): Promise<PullRequestInfo | undefined>;
  listIssueComments(owner: string, repo: string, number: number): Promise<IssueComment[]>;
  createIssueComment(owner: string, repo: string, number: number, body: string): Promise<IssueComment>;
  updateIssueComment(owner: string, repo: string, commentId: number, body: string): Promise<IssueComment>;
  deleteIssueComment(owner: string, repo: string, commentId: number): Promise<void>;
  updatePullRequestBody(owner: string, repo: string, number: number, body: string): Promise<void>;
  listReviewComments(owner: string, repo: string, number: number): Promise<ReviewComment[]>;
  createReview(owner: string, repo: string, number: number, input: CreateReviewInput): Promise<{ id: number }>;
  createReviewComment(
    owner: string,
    repo: string,
    number: number,
    input: ReviewCommentInput & { commitId: string },
  ): Promise<ReviewComment>;
  replyToReviewComment(owner: string, repo: string, number: number, commentId: number, body: string): Promise<ReviewComment>;
  listPullRequestFiles(owner: string, repo: string, number: number): Promise<PullRequestFile[]>;
  fileExistsAtRef(owner: string, repo: string, path: string, ref: string): Promise<boolean>;
  listCheckRuns(owner: string, repo: string, ref: string): Promise<CheckRunInfo[]>;
  createCheckRun(owner: string, repo: string, input: CreateCheckRunInput): Promise<CheckRunInfo>;
  updateCheckRun(owner: string, repo: string, id: number, input: UpdateCheckRunInput): Promise<CheckRunInfo>;
  createCommitStatus(owner: string, repo: string, sha: string, input: {
    state: CommitStatusState;
    context: string;
    description: string;
    targetUrl?: string;
  }): Promise<void>;
}

export interface CreateGitHubClientOptions {
  token: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
  log?: Logger;
  timeoutMs?: number;
  apiVersion?: string;
}
