import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, type ShadowConfig } from "../config.ts";
import { readCommit, readFileAtRevision } from "../git.ts";
import { createGitHubClient, type GitHubClient, type Logger } from "../github.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "../model.ts";
import { postSkippedCheck } from "./check.ts";
import { runAskCommand, runDescribeCommand } from "./commands.ts";
import { messageOf } from "./helpers.ts";
import { runReview } from "./review.ts";
import { routeEvent } from "./route.ts";
import type { ActionInput, ActionResult } from "./types.ts";

/**
 * Event routing for CI and the shared posting pipeline. GitHub writes still
 * happen only through the typed client from `github.ts`; this module decides
 * *what* to write, never *how* to call the API.
 */

export interface ActionPolicy {
  config: ShadowConfig;
  /** Revision the repo policy layer came from; absent when read from the working tree. */
  baseRevision?: string;
  /** True when the PR head's `.review.yml` differs from the base revision's. */
  repoConfigChanged: boolean;
  /** Walkthrough note when the PR changes its own review config. */
  note?: string;
}

export interface LoadActionPolicyOptions {
  cwd: string;
  eventName: string;
  payload: unknown;
  home?: string;
  /** Required for `issue_comment` events, where the PR base arrives via the API. */
  client?: GitHubClient;
}

export interface MainOptions {
  cwd?: string;
  home?: string;
  /** Inject the GitHub/model clients (tests); defaults to token/env clients. */
  client?: GitHubClient;
  modelClient?: ModelClient;
  log?: Logger;
}

interface PolicyBase {
  revision: string;
  headRevision?: string;
}

/**
 * The repo layer of `.review.yml` comes from the base commit for GitHub runs:
 * a PR cannot disable its own scanners, turn rules off, add feedback
 * dismissals, or inject owner instructions. Local CLI commands keep loading
 * the working-tree config through `loadConfig`.
 */
export async function loadActionPolicy(options: LoadActionPolicyOptions): Promise<ActionPolicy> {
  const base = await resolvePolicyBase(options);
  const configOptions = {
    cwd: options.cwd,
    ...(options.home === undefined ? {} : { home: options.home }),
  };
  if (base === undefined) {
    // Only non-PR events reach here (an issue_comment on a plain issue, or an
    // unsupported event that routeEvent skips). PR-bearing events must never
    // fall back to the head checkout's config.
    return { config: loadConfig(configOptions).config, repoConfigChanged: false };
  }

  const configPath = ".review.yml";
  const baseText = readFileAtRevision(options.cwd, base.revision, configPath);
  // The head comparison only feeds a note. If the head revision is absent or
  // not fetched, do not substitute HEAD and do not fail the review: skip the
  // comparison rather than compare against the wrong tree.
  const headRevision = base.headRevision;
  let headAvailable = false;
  let headText: string | undefined;
  if (
    headRevision !== undefined &&
    readCommit(options.cwd, headRevision) !== undefined
  ) {
    headAvailable = true;
    headText = readFileAtRevision(options.cwd, headRevision, configPath);
  }
  const config = loadConfig({
    ...configOptions,
    repoConfig: {
      path: `${join(options.cwd, configPath)} (at ${base.revision.slice(0, 7)})`,
      content: baseText,
    },
  }).config;
  const repoConfigChanged = headAvailable && baseText !== headText;
  const note = repoConfigChanged
    ? `PR changes .review.yml; this review used the base revision (${base.revision.slice(0, 7)}) policy, not the PR's config changes`
    : headRevision !== undefined && !headAvailable
      ? `PR head ${headRevision.slice(0, 7)} is not in this checkout; .review.yml changes could not be compared against the base revision`
      : undefined;
  return {
    config,
    baseRevision: base.revision,
    repoConfigChanged,
    ...(note === undefined ? {} : { note }),
  };
}

async function resolvePolicyBase(options: LoadActionPolicyOptions): Promise<PolicyBase | undefined> {
  const root = asRecord(options.payload);
  if (root === undefined) return undefined;

  if (options.eventName === "pull_request" || options.eventName === "pull_request_target") {
    const pr = asRecord(root.pull_request);
    if (pr === undefined) {
      throw new Error("PR payload has no pull_request object; cannot load the base review policy");
    }
    const base = asRecord(pr.base);
    const sha = stringField(base, "sha");
    const ref = stringField(base, "ref");
    if (sha === "" && ref === "") {
      throw new Error("PR payload has no base sha or ref; cannot load the base review policy");
    }
    const revision = pickRevision(options.cwd, sha, ref);
    if (revision === undefined) {
      throw new Error(
        `PR base revision is not available in this checkout (base ${sha || ref}); fetch-depth 0 is required`,
      );
    }
    const headSha = stringField(asRecord(pr.head), "sha");
    return {
      revision,
      ...(headSha === "" ? {} : { headRevision: headSha }),
    };
  }

  if (options.eventName === "issue_comment") {
    const issue = asRecord(root.issue);
    if (issue === undefined || asRecord(issue.pull_request) === undefined) return undefined;
    const number = numberField(issue, "number");
    const fullName = stringField(asRecord(root.repository), "full_name");
    const [owner, repo] = fullName.split("/");
    if (
      number === undefined ||
      owner === undefined ||
      repo === undefined ||
      owner === "" ||
      repo === "" ||
      options.client === undefined
    ) {
      throw new Error(
        "issue_comment on a PR is missing its number, repository or GitHub client; cannot load the base review policy",
      );
    }
    const pr = await options.client.getPullRequest(owner, repo, number);
    const revision = pickRevision(options.cwd, pr.baseSha, pr.baseRef);
    if (revision === undefined) {
      throw new Error(
        `PR base revision is not available in this checkout (base ${pr.baseSha || pr.baseRef}); fetch-depth 0 is required`,
      );
    }
    return {
      revision,
      ...(pr.headSha === "" ? {} : { headRevision: pr.headSha }),
    };
  }

  return undefined;
}

/** Prefer the PR's recorded base SHA; fall back to the fetched base branch. */
function pickRevision(cwd: string, baseSha: string, baseRef: string): string | undefined {
  const candidates = [baseSha, baseRef === "" ? "" : `origin/${baseRef}`];
  for (const candidate of candidates) {
    if (candidate !== "" && readCommit(cwd, candidate) !== undefined) return candidate;
  }
  return undefined;
}

export async function runAction(input: ActionInput): Promise<ActionResult> {
  const log = input.log ?? (() => {});
  const routed = routeEvent(input.eventName, input.payload, {
    skipDrafts: input.config.review.skipDrafts,
  });

  if (routed.kind === "skip") {
    if (routed.log !== undefined) log(routed.log);
    log(`shadow skipped: ${routed.reason}`);
    if (routed.check !== undefined) {
      await postSkippedCheck({
        client: input.client,
        owner: routed.check.owner,
        repo: routed.check.repo,
        headSha: routed.check.headSha,
        reason: routed.reason,
        log,
        ...(input.checkAppId === undefined ? {} : { appId: input.checkAppId }),
      });
    }
    return { code: 0, out: `skipped: ${routed.reason}` };
  }

  if (routed.kind === "describe") return await runDescribeCommand(input, routed, log);
  if (routed.kind === "ask") return await runAskCommand(input, routed, log);

  return await runReview(input, routed, log);
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  options: MainOptions = {},
): Promise<ActionResult> {
  const cwd = options.cwd ?? process.cwd();
  const eventName = env.GITHUB_EVENT_NAME ?? "";
  const eventPath = env.GITHUB_EVENT_PATH;
  if (eventPath === undefined || eventPath === "") {
    return { code: 2, out: "GITHUB_EVENT_PATH is not set" };
  }

  let payload: unknown;
  try {
    payload = JSON.parse(readFileSync(eventPath, "utf8"));
  } catch (error) {
    return { code: 2, out: `cannot read the event payload: ${messageOf(error)}` };
  }

  const log = options.log ?? ((line: string) => console.error(line));
  let client = options.client;
  if (client === undefined) {
    const token = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";
    if (token === "") return { code: 2, out: "GITHUB_TOKEN is not set" };
    client = createGitHubClient({ token, log });
  }

  let policy: ActionPolicy;
  try {
    policy = await loadActionPolicy({
      cwd,
      ...(options.home === undefined ? {} : { home: options.home }),
      eventName,
      payload,
      client,
    });
  } catch (error) {
    return {
      code: 2,
      out:
        error instanceof ConfigError
          ? `invalid config: ${messageOf(error)}`
          : `cannot load review policy: ${messageOf(error)}`,
    };
  }

  const apiKey = env.OPENCODE_API_KEY ?? "";
  const checkAppId = positiveInteger(env.SHADOW_CHECK_APP_ID);
  const modelClient: ModelClient =
    options.modelClient ??
    (apiKey === ""
      ? {
          complete: async () => {
            throw new ModelError("OPENCODE_API_KEY is not set", 0);
          },
        }
      : createOpenCodeClient({ apiKey, model: policy.config.model }));

  return await runAction({
    cwd,
    eventName,
    payload,
    config: policy.config,
    ...(checkAppId === undefined ? {} : { checkAppId }),
    ...(policy.note === undefined ? {} : { policyNote: policy.note }),
    client,
    modelClient,
    log,
  });
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(value: unknown, key: string): string {
  const field = asRecord(value)?.[key];
  return typeof field === "string" ? field : "";
}

function numberField(value: unknown, key: string): number | undefined {
  const field = asRecord(value)?.[key];
  return typeof field === "number" && Number.isInteger(field) ? field : undefined;
}
