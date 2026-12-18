import type { ShadowConfig } from "../config.ts";
import type { GitHubClient, Logger } from "../github.ts";
import type { ModelClient } from "../model.ts";
import type { PriorFindingSummary } from "../prompt.ts";
import type { Category } from "../report.ts";

export interface ActionInput {
  cwd: string;
  eventName: string;
  payload: unknown;
  config: ShadowConfig;
  /** Walkthrough note when the PR's own `.review.yml` differs from base policy. */
  policyNote?: string;
  /** App id of the token that owns new check runs, when known. */
  checkAppId?: number;
  client: GitHubClient;
  modelClient: ModelClient;
  log?: Logger;
}

export interface ActionResult {
  code: number;
  out: string;
}

export interface PriorFinding extends PriorFindingSummary {
  commentId: number;
  /** Anchor line from the prior inline comment; null when GitHub no longer maps it. */
  line: number | null;
  /** Category parsed from the prior inline header, when present. */
  category?: Category;
}
