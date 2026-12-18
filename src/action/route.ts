import type { ShadowConfig } from "../config.ts";
import type { PullRequestInfo } from "../github.ts";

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
  | { kind: "skip"; reason: string; log?: string; check?: SkipCheckTarget };

/** The PR head a visible skip check may be posted on (same-repo PR events). */
export interface SkipCheckTarget {
  owner: string;
  repo: string;
  headSha: string;
}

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
    if (
      action !== "opened" &&
      action !== "synchronize" &&
      action !== "reopened" &&
      action !== "ready_for_review"
    ) {
      return { kind: "skip", reason: `pull_request action ${action || "(none)"} is not handled` };
    }
    const sender = asRecord(root.sender);
    if (stringField(sender, "type") === "Bot") return { kind: "skip", reason: "actor is a bot" };

    const pr = asRecord(root.pull_request);
    if (pr === undefined) return { kind: "skip", reason: "event has no pull_request" };
    const head = asRecord(pr.head);
    const headSha = stringField(head, "sha");
    const check =
      headSha === "" ? undefined : { owner, repo, headSha };
    if (pr.draft === true && options.skipDrafts) {
      return {
        kind: "skip",
        reason: "draft PR and review.skipDrafts is true",
        ...(check === undefined ? {} : { check }),
      };
    }
    if (hasSkipMarker(stringField(pr, "title")) || hasSkipMarker(stringField(pr, "body"))) {
      return {
        kind: "skip",
        reason: "[skip shadow] marker in title or body",
        ...(check === undefined ? {} : { check }),
      };
    }
    if (hasSkipLabel(pr.labels)) {
      return {
        kind: "skip",
        reason: "shadow:skip label",
        ...(check === undefined ? {} : { check }),
      };
    }

    const headRepo = head === undefined ? undefined : asRecord(head.repo);
    if (stringField(headRepo, "full_name") !== "" && stringField(headRepo, "full_name") !== fullName) {
      return { kind: "skip", reason: "fork pull request (the model key must not reach forks)" };
    }

    const number = numberField(pr, "number") ?? numberField(root, "number");
    if (number === undefined) return { kind: "skip", reason: "event has no pull request number" };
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
      // Keep the whole remainder: the question itself may contain spaces.
      const question = rest.slice(command.length).trim();
      if (question === "") return { kind: "skip", reason: "@shadow ask needs a question" };
      return { kind: "ask", owner, repo, number, question };
    }
    return { kind: "skip", reason: `unknown @shadow command: ${command || "(none)"}` };
  }

  return { kind: "skip", reason: `event ${eventName || "(none)"} is not handled` };
}

export function guardAgainstReview(pr: PullRequestInfo, config: ShadowConfig): string | undefined {
  if (pr.state !== "open") return "pull request is not open";
  if (pr.authorType === "Bot") return "PR author is a bot";
  if (pr.draft && config.review.skipDrafts) return "draft PR and review.skipDrafts is true";
  if (hasSkipMarker(pr.title) || hasSkipMarker(pr.body)) return "[skip shadow] marker in title or body";
  if ((pr.labels ?? []).some((label) => label === "shadow:skip")) return "shadow:skip label";
  return undefined;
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
