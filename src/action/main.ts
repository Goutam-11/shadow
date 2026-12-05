import { readFileSync } from "node:fs";
import type { ShadowConfig } from "../config.ts";
import { loadConfig } from "../config.ts";
import { createGitHubClient } from "../github.ts";
import { ModelError, createOpenCodeClient, type ModelClient } from "../model.ts";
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

export async function runAction(input: ActionInput): Promise<ActionResult> {
  const log = input.log ?? (() => {});
  const routed = routeEvent(input.eventName, input.payload, {
    skipDrafts: input.config.review.skipDrafts,
  });

  if (routed.kind === "skip") {
    if (routed.log !== undefined) log(routed.log);
    log(`shadow skipped: ${routed.reason}`);
    return { code: 0, out: `skipped: ${routed.reason}` };
  }

  if (routed.kind === "describe") return await runDescribeCommand(input, routed, log);
  if (routed.kind === "ask") return await runAskCommand(input, routed, log);

  return await runReview(input, routed, log);
}

export async function main(env: NodeJS.ProcessEnv = process.env): Promise<ActionResult> {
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

  let config: ShadowConfig;
  try {
    config = loadConfig({ cwd: process.cwd() }).config;
  } catch (error) {
    return { code: 2, out: `invalid config: ${messageOf(error)}` };
  }

  const token = env.GITHUB_TOKEN ?? env.GH_TOKEN ?? "";
  if (token === "") return { code: 2, out: "GITHUB_TOKEN is not set" };

  const client = createGitHubClient({ token, log: (line) => console.error(line) });
  const apiKey = env.OPENCODE_API_KEY ?? "";
  const modelClient: ModelClient =
    apiKey === ""
      ? {
          complete: async () => {
            throw new ModelError("OPENCODE_API_KEY is not set", 0);
          },
        }
      : createOpenCodeClient({ apiKey, model: config.model });

  return await runAction({
    cwd: process.cwd(),
    eventName,
    payload,
    config,
    client,
    modelClient,
    log: (line) => console.error(line),
  });
}
