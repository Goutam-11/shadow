import { VERSION } from "../version.ts";
import { GitHubError } from "./errors.ts";
import {
  checkOutputBody,
  isRecord,
  mapCheckRun,
  mapIssueComment,
  mapPullRequest,
  mapPullRequestFile,
  mapReviewComment,
  numberOr,
  reviewCommentBody,
} from "./mappers.ts";
import {
  CHECK_RUN_NAME,
  GITHUB_API_VERSION,
  type CreateGitHubClientOptions,
  type GitHubClient,
} from "./types.ts";

/**
 * The only module that talks to GitHub (single-writer rule). It is a thin REST
 * client: no SDK, plain `fetch`, API version pinned to 2026-03-10 (D24/§2).
 * Every write goes through `request()` so method + path are logged.
 */

const DEFAULT_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 30_000;
const PER_PAGE = 100;
const MAX_PAGES = 20;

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
      return items.map((item) => mapPullRequestFile(item));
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

function enc(value: string | number): string {
  return encodeURIComponent(String(value));
}

function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
