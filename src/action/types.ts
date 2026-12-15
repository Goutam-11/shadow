import type { ShadowConfig } from "../config.ts";
import type { GitHubClient, Logger } from "../github.ts";
import type { ModelClient } from "../model.ts";
import type { PriorFindingSummary } from "../prompt.ts";

export interface ActionInput {
  cwd: string;
  eventName: string;
  payload: unknown;
  config: ShadowConfig;
  /** Walkthrough note when the PR's own `.review.yml` differs from base policy. */
  policyNote?: string;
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
}
