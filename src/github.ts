import { VERSION } from "./version.ts";

/**
 * The only module that talks to GitHub (single-writer rule). It is a thin REST
 * client: no SDK, plain `fetch`, API version pinned to 2026-03-10 (D24/§2).
 * Every write goes through `request()` so method + path are logged.
 */

export const GITHUB_API_VERSION = "2026-03-10";
export const CHECK_RUN_NAME = "shadow";
const DEFAULT_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const PER_PAGE = 100;
const MAX_PAGES = 20;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
export type Logger = (line: string) => void;

export class GitHubError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;

  constructor(input: { status: number; method: string; path: string; body: string; message?: string }) {
    super(input.message ?? `${input.method} ${input.path} failed with ${input.status}`);
    this.name = "GitHubError";
    this.status = input.status;
    this.method = input.method;
    this.path = input.path;
    this.body = input.body;
  }

  /** 403/404 on the checks API means `checks: write` is absent (M4). */
  get isChecksUnavailable(): boolean {
    if (this.status !== 403 && this.status !== 404) return false;
    return /check/i.test(`${this.path} ${this.body}`) || this.status === 403;
  }
}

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

export function createGitHubClient(options: CreateGitHubClientOptions): GitHubClient {
  if (options.token.trim() === "") {
    throw new GitHubError({ status: 401, method: "AUTH", path: "github", body: "empty token" });
  }

  const apiBase = (options.apiBaseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const apiVersion = options.apiVersion ?? GITHUB_API_VERSION;

  async function request(
    method: string,
    path: string,
    body?: unknown,
    allow404 = false,
  ): Promise<unknown> {
    log(`${method} ${path}`);
    let response: Response;
    try {
      response = await fetchImpl(`${apiBase}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          "user-agent": `shadow/${VERSION}`,
          "x-github-api-version": apiVersion,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GitHubError({
        status: 0,
        method,
        path,
        body: "",
        message: `${method} ${path} failed: ${errorMessage(error)}`,
      });
    }

    if (allow404 && response.status === 404) return undefined;

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new GitHubError({
        status: response.status,
        method,
        path,
        body: text.slice(0, 2_000),
        message: `${method} ${path} failed with ${response.status}`,
      });
    }

    const text = await response.text();
    if (text === "") return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new GitHubError({
        status: response.status,
        method,
        path,
        body: text.slice(0, 500),
        message: `${method} ${path} returned non-JSON`,
      });
    }
  }

  async function listAll(path: string): Promise<unknown[]> {
    const items: unknown[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const separator = path.includes("?") ? "&" : "?";
      const chunk = await request("GET", `${path}${separator}per_page=${PER_PAGE}&page=${page}`);
      if (!Array.isArray(chunk)) return items;
      items.push(...chunk);
      if (chunk.length < PER_PAGE) break;
    }
    return items;
  }

  return {
    async getPullRequest(owner, repo, number) {
      const raw = await request("GET", `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`);
      return mapPullRequest(raw, owner, repo, number);
    },

    async findPullRequestForHead(owner, repo, branch) {
      const raw = await request(
        "GET",
        `/repos/${enc(owner)}/${enc(repo)}/pulls?state=open&head=${enc(`${owner}:${branch}`)}&per_page=10`,
      );
      if (!Array.isArray(raw) || raw.length === 0) return undefined;
      return mapPullRequest(raw[0], owner, repo, numberOr(raw[0], "number"));
    },

    async listIssueComments(owner, repo, number) {
      const items = await listAll(`/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`);
      return items.map((item) => mapIssueComment(item));
    },

    async createIssueComment(owner, repo, number, body) {
      const raw = await request("POST", `/repos/${enc(owner)}/${enc(repo)}/issues/${number}/comments`, { body });
      return mapIssueComment(raw);
    },

    async updateIssueComment(owner, repo, commentId, body) {
      const raw = await request("PATCH", `/repos/${enc(owner)}/${enc(repo)}/issues/comments/${commentId}`, { body });
      return mapIssueComment(raw);
    },

    async deleteIssueComment(owner, repo, commentId) {
      await request("DELETE", `/repos/${enc(owner)}/${enc(repo)}/issues/comments/${commentId}`);
    },

    async updatePullRequestBody(owner, repo, number, body) {
      await request("PATCH", `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}`, { body });
    },

    async listReviewComments(owner, repo, number) {
      const items = await listAll(`/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/comments`);
      return items.map((item) => mapReviewComment(item));
    },

    async createReview(owner, repo, number, input) {
      const raw = await request("POST", `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/reviews`, {
        commit_id: input.commitId,
        body: input.body,
        event: "COMMENT",
        comments: input.comments.map(reviewCommentBody),
      });
      return { id: numberOr(raw, "id") };
    },

    async createReviewComment(owner, repo, number, input) {
      const raw = await request("POST", `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/comments`, {
        commit_id: input.commitId,
        ...reviewCommentBody(input),
      });
      return mapReviewComment(raw);
    },

    async replyToReviewComment(owner, repo, number, commentId, body) {
      const raw = await request(
        "POST",
        `/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/comments/${commentId}/replies`,
        { body },
      );
      return mapReviewComment(raw);
    },

    async listPullRequestFiles(owner, repo, number) {
      const items = await listAll(`/repos/${enc(owner)}/${enc(repo)}/pulls/${number}/files`);
      return items.map((item) => ({
        path: requiredString(item, "filename"),
        status: fileStatus(stringOr(item, "status")),
      }));
    },

    async fileExistsAtRef(owner, repo, path, ref) {
      const raw = await request(
        "GET",
        `/repos/${enc(owner)}/${enc(repo)}/contents/${encodePath(path)}?ref=${enc(ref)}`,
        undefined,
        true,
      );
      return raw !== undefined;
    },

    async listCheckRuns(owner, repo, ref) {
      const raw = await request(
        "GET",
        `/repos/${enc(owner)}/${enc(repo)}/commits/${enc(ref)}/check-runs?check_name=${CHECK_RUN_NAME}&filter=all&per_page=${PER_PAGE}`,
      );
      const runs = isRecord(raw) && Array.isArray(raw.check_runs) ? raw.check_runs : [];
      return runs.map((item) => mapCheckRun(item));
    },

    async createCheckRun(owner, repo, input) {
      const raw = await request("POST", `/repos/${enc(owner)}/${enc(repo)}/check-runs`, {
        name: input.name,
        head_sha: input.headSha,
        status: input.status,
        ...(input.startedAt === undefined ? {} : { started_at: input.startedAt }),
        ...(input.completedAt === undefined ? {} : { completed_at: input.completedAt }),
        ...(input.conclusion === undefined ? {} : { conclusion: input.conclusion }),
        ...(input.output === undefined ? {} : { output: checkOutputBody(input.output) }),
      });
      return mapCheckRun(raw);
    },

    async updateCheckRun(owner, repo, id, input) {
      const raw = await request("PATCH", `/repos/${enc(owner)}/${enc(repo)}/check-runs/${id}`, {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.conclusion === undefined ? {} : { conclusion: input.conclusion }),
        ...(input.startedAt === undefined ? {} : { started_at: input.startedAt }),
        ...(input.completedAt === undefined ? {} : { completed_at: input.completedAt }),
        ...(input.output === undefined ? {} : { output: checkOutputBody(input.output) }),
      });
      return mapCheckRun(raw);
    },

    async createCommitStatus(owner, repo, sha, input) {
      await request("POST", `/repos/${enc(owner)}/${enc(repo)}/statuses/${enc(sha)}`, {
        state: input.state,
        context: input.context,
        description: input.description,
        ...(input.targetUrl === undefined ? {} : { target_url: input.targetUrl }),
      });
    },
  };
}

function mapPullRequest(raw: unknown, owner: string, repo: string, number: number): PullRequestInfo {
  const head = isRecord(raw) ? raw.head : undefined;
  const base = isRecord(raw) ? raw.base : undefined;
  const headRepo = isRecord(head) ? head.repo : undefined;
  const user = isRecord(raw) ? raw.user : undefined;
  return {
    owner,
    repo,
    number: typeof raw === "object" && raw !== null && "number" in raw ? numberOr(raw, "number") : number,
    state: stringOr(raw, "state") === "closed" ? "closed" : "open",
    draft: booleanOr(raw, "draft"),
    title: stringOr(raw, "title"),
    body: stringOr(raw, "body"),
    headSha: requiredString(head, "sha"),
    headRef: requiredString(head, "ref"),
    headRepoFullName: isRecord(headRepo) ? stringOr(headRepo, "full_name") : "",
    baseRef: requiredString(base, "ref"),
    baseSha: requiredString(base, "sha"),
    authorLogin: isRecord(user) ? stringOr(user, "login") : "",
    authorType: authorType(user),
  };
}

function mapIssueComment(raw: unknown): IssueComment {
  const user = isRecord(raw) ? raw.user : undefined;
  return {
    id: numberOr(raw, "id"),
    body: stringOr(raw, "body"),
    authorLogin: isRecord(user) ? stringOr(user, "login") : "",
    authorType: authorType(user),
  };
}

function mapReviewComment(raw: unknown): ReviewComment {
  const user = isRecord(raw) ? raw.user : undefined;
  return {
    id: numberOr(raw, "id"),
    path: stringOr(raw, "path"),
    line: typeof raw === "object" && raw !== null && "line" in raw && typeof raw.line === "number" ? raw.line : null,
    body: stringOr(raw, "body"),
    commitId: nullableString(raw, "commit_id"),
    inReplyToId:
      typeof raw === "object" && raw !== null && "in_reply_to_id" in raw && typeof raw.in_reply_to_id === "number"
        ? raw.in_reply_to_id
        : null,
    authorLogin: isRecord(user) ? stringOr(user, "login") : "",
    authorType: authorType(user),
  };
}

function mapCheckRun(raw: unknown): CheckRunInfo {
  return {
    id: numberOr(raw, "id"),
    name: stringOr(raw, "name"),
    status: stringOr(raw, "status"),
    conclusion: nullableString(raw, "conclusion"),
    headSha: stringOr(raw, "head_sha"),
  };
}

function reviewCommentBody(input: ReviewCommentInput): Record<string, unknown> {
  return {
    path: input.path,
    line: input.line,
    side: input.side,
    ...(input.startLine === undefined
      ? {}
      : { start_line: input.startLine, start_side: input.startSide ?? "RIGHT" }),
    body: input.body,
  };
}

function checkOutputBody(output: CheckOutput): Record<string, unknown> {
  return {
    title: output.title,
    summary: output.summary,
    ...(output.text === undefined ? {} : { text: output.text }),
    ...(output.annotations === undefined
      ? {}
      : {
          annotations: output.annotations.map((annotation) => ({
            path: annotation.path,
            start_line: annotation.startLine,
            end_line: annotation.endLine,
            annotation_level: annotation.annotationLevel,
            message: annotation.message,
            ...(annotation.title === undefined ? {} : { title: annotation.title }),
          })),
        }),
  };
}

function fileStatus(value: string): PullRequestFileStatus {
  switch (value) {
    case "added":
    case "modified":
    case "removed":
    case "renamed":
    case "copied":
    case "unchanged":
      return value;
    default:
      return "changed";
  }
}

function authorType(user: unknown): GitHubAuthorType {
  const type = isRecord(user) ? stringOr(user, "type") : "";
  return type === "Bot" ? "Bot" : type === "Organization" ? "Organization" : "User";
}

function requiredString(value: unknown, key: string): string {
  const result = stringOr(value, key);
  if (result === "") throw new GitHubError({ status: 0, method: "PARSE", path: key, body: "", message: `GitHub response missing ${key}` });
  return result;
}

function stringOr(value: unknown, key: string): string {
  if (typeof value !== "object" || value === null) return "";
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : "";
}

function nullableString(value: unknown, key: string): string | null {
  if (typeof value !== "object" || value === null) return null;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : null;
}

function numberOr(value: unknown, key: string): number {
  if (typeof value !== "object" || value === null) return 0;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" ? field : 0;
}

function booleanOr(value: unknown, key: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  const field = (value as Record<string, unknown>)[key];
  return field === true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function enc(value: string | number): string {
  return encodeURIComponent(String(value));
}

function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
