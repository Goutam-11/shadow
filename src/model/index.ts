import { randomUUID } from "node:crypto";
import { MAX_OUTPUT_TOKENS } from "../prompt.ts";
import { VERSION } from "../version.ts";

/**
 * The only module that calls the model endpoint (single-writer rule). The Go
 * API is OpenAI-compatible and has no vendor SDK; plain fetch only (D4).
 */

export const DEFAULT_BASE_URL = "https://opencode.ai/inference/go";
const DEFAULT_TIMEOUT_MS = 60_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_JITTER_MS = 3_000;

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface ModelRequest {
  system: string;
  user: string;
}

export interface ModelResponse {
  content: string;
  usage: ModelUsage;
  model: string;
  attempts: number;
}

export interface ModelClient {
  complete(request: ModelRequest): Promise<ModelResponse>;
}

export class ModelError extends Error {
  readonly attempts: number;
  readonly status: number | undefined;

  constructor(message: string, attempts: number, status?: number) {
    super(message);
    this.name = "ModelError";
    this.attempts = attempts;
    this.status = status;
  }
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "off";

export interface OpenCodeClientOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  /**
   * Reasoning tokens count against `max_tokens` on the Go reasoning models.
   * "none" keeps the 8k completion budget for JSON; "off" omits the field.
   */
  reasoningEffort?: ReasoningEffort;
  /** Stable per conversation; retries reuse it. Defaults to a fresh uuid. */
  sessionId?: string;
}

export function createOpenCodeClient(options: OpenCodeClientOptions): ModelClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/v1/chat/completions`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const random = options.random ?? Math.random;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputTokens = options.maxOutputTokens ?? MAX_OUTPUT_TOKENS;
  const sessionId = options.sessionId ?? `shadow-${randomUUID()}`;
  let reasoningEffort: ReasoningEffort = options.reasoningEffort ?? "none";

  return {
    async complete(request: ModelRequest): Promise<ModelResponse> {
      let jsonMode = true;
      let retries = 0;
      let requests = 0;

      while (true) {
        requests += 1;
        const payload: Record<string, unknown> = {
          model: options.model,
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.user },
          ],
          max_tokens: maxOutputTokens,
          temperature: 0.1,
        };
        if (jsonMode) payload.response_format = { type: "json_object" };
        if (reasoningEffort !== "off") payload.reasoning_effort = reasoningEffort;

        let response: Response;
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              authorization: `Bearer ${options.apiKey}`,
              "content-type": "application/json",
              "user-agent": `shadow/${VERSION}`,
              "x-opencode-session": sessionId,
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (error) {
          if (retries < 1) {
            retries += 1;
            await sleep(backoff(random));
            continue;
          }
          throw new ModelError(
            `model request failed after ${requests} attempts: ${errorMessage(error)}`,
            requests,
          );
        }

        if (response.status === 400 && jsonMode) {
          // M3: do not trust response_format support; retry once without it.
          jsonMode = false;
          continue;
        }

        if (response.status === 400 && reasoningEffort !== "off") {
          // Not every Go model accepts reasoning_effort; negotiate it down.
          reasoningEffort = "off";
          continue;
        }

        if (response.status === 429 || response.status >= 500) {
          if (retries < 1) {
            retries += 1;
            await sleep(backoff(random));
            continue;
          }
          throw new ModelError(
            `model returned ${response.status} twice (${requests} requests)`,
            requests,
            response.status,
          );
        }

        if (!response.ok) {
          throw new ModelError(
            `model returned ${response.status} (${requests} request${requests === 1 ? "" : "s"})`,
            requests,
            response.status,
          );
        }

        let body: unknown;
        try {
          body = await response.json();
        } catch (error) {
          throw new ModelError(
            `model response was not JSON: ${errorMessage(error)}`,
            requests,
            response.status,
          );
        }

        const content = contentOf(body);
        if (content === undefined) {
          const finish = finishReasonOf(body);
          throw new ModelError(
            finish === "length"
              ? `model hit the ${maxOutputTokens}-token cap before producing JSON (reasoning tokens count against it)`
              : "model response had no message content",
            requests,
            response.status,
          );
        }
        if (finishReasonOf(body) === "length") {
          throw new ModelError(
            `model hit the ${maxOutputTokens}-token cap before finishing its JSON`,
            requests,
            response.status,
          );
        }

        const usage = usageOf(body);
        const model = isRecord(body) && typeof body.model === "string" ? body.model : options.model;
        return { content, usage, model, attempts: requests };
      }
    },
  };
}

function backoff(random: () => number): number {
  return BACKOFF_BASE_MS + Math.floor(random() * BACKOFF_JITTER_MS);
}

function finishReasonOf(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  const first = body.choices[0];
  if (!isRecord(first) || typeof first.finish_reason !== "string") return undefined;
  return first.finish_reason;
}

function contentOf(body: unknown): string | undefined {
  if (!isRecord(body) || !Array.isArray(body.choices)) return undefined;
  const first = body.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return undefined;
  const content = first.message.content;
  if (typeof content === "string") return content.trim() === "" ? undefined : content;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    return text === "" ? undefined : text;
  }
  return undefined;
}

function usageOf(body: unknown): ModelUsage {
  if (!isRecord(body) || !isRecord(body.usage)) return { inputTokens: 0, outputTokens: 0 };
  return {
    inputTokens: typeof body.usage.prompt_tokens === "number" ? body.usage.prompt_tokens : 0,
    outputTokens: typeof body.usage.completion_tokens === "number" ? body.usage.completion_tokens : 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
