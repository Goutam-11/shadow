/**
 * REST payload → typed object mapping, plus the request body builders and the
 * field guards every mapper uses. GitHub responses are untrusted JSON, so each
 * mapper reads only the fields the contract names and falls back to a safe
 * default.
 */

import { GitHubError } from "./errors.ts";
import type {
  CheckRunApp,
  CheckOutput,
  CheckRunInfo,
  GitHubAuthorType,
  IssueComment,
  PullRequestFile,
  PullRequestFileStatus,
  PullRequestInfo,
  ReviewComment,
  ReviewCommentInput,
} from "./types.ts";

export function mapPullRequest(raw: unknown, owner: string, repo: string, number: number): PullRequestInfo {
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
    labels:
      isRecord(raw) && Array.isArray(raw.labels)
        ? raw.labels
            .map((label) =>
              isRecord(label) && typeof label.name === "string" ? label.name : undefined,
            )
            .filter((name): name is string => name !== undefined)
        : [],
  };
}

export function mapIssueComment(raw: unknown): IssueComment {
  const user = isRecord(raw) ? raw.user : undefined;
  return {
    id: numberOr(raw, "id"),
    body: stringOr(raw, "body"),
    authorLogin: isRecord(user) ? stringOr(user, "login") : "",
    authorType: authorType(user),
  };
}

export function mapReviewComment(raw: unknown): ReviewComment {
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

export function mapCheckRun(raw: unknown): CheckRunInfo {
  return {
    id: numberOr(raw, "id"),
    name: stringOr(raw, "name"),
    status: stringOr(raw, "status"),
    conclusion: nullableString(raw, "conclusion"),
    headSha: stringOr(raw, "head_sha"),
    app: mapCheckRunApp(raw),
  };
}

function mapCheckRunApp(raw: unknown): CheckRunApp | null {
  const app = isRecord(raw) ? raw.app : undefined;
  if (!isRecord(app) || typeof app.id !== "number" || !Number.isInteger(app.id)) return null;
  return {
    id: app.id,
    slug: stringOr(app, "slug"),
    name: stringOr(app, "name"),
  };
}

export function mapPullRequestFile(raw: unknown): PullRequestFile {
  return {
    path: requiredString(raw, "filename"),
    status: fileStatus(stringOr(raw, "status")),
  };
}

export function reviewCommentBody(input: ReviewCommentInput): Record<string, unknown> {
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

export function checkOutputBody(output: CheckOutput): Record<string, unknown> {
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

export function numberOr(value: unknown, key: string): number {
  if (typeof value !== "object" || value === null) return 0;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "number" ? field : 0;
}

function booleanOr(value: unknown, key: string): boolean {
  if (typeof value !== "object" || value === null) return false;
  const field = (value as Record<string, unknown>)[key];
  return field === true;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
