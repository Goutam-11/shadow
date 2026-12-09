import { describe, expect, test } from "bun:test";
import { ModelError, createOpenCodeClient, type FetchLike } from "../src/model.ts";

const successBody = {
  model: "deepseek-v4.1-flash",
  choices: [{ message: { role: "assistant", content: '{"ok":true}' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
};

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientWith(responses: Response[], sleeps: number[] = []) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = responses.shift();
    if (next === undefined) throw new Error("no fake response left");
    return next;
  };
  const client = createOpenCodeClient({
    apiKey: "test-key",
    model: "deepseek-v4.1-flash",
    fetchImpl,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    random: () => 0,
  });
  return { client, calls, sleeps };
}

describe("OpenCode client", () => {
  test("sends the OpenAI-compatible request and returns content plus usage", async () => {
    const { client, calls } = clientWith([response(successBody)]);

    const result = await client.complete({ system: "system", user: "user" });

    expect(result).toEqual({
      content: '{"ok":true}',
      usage: { inputTokens: 10, outputTokens: 5 },
      model: "deepseek-v4.1-flash",
      attempts: 1,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://opencode.ai/inference/go/v1/chat/completions");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key");
    expect(headers["user-agent"]).toBe("shadow/1.0.0");
    expect(headers["x-opencode-session"]).toMatch(/^shadow-/);
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>;
    expect(body.model).toBe("deepseek-v4.1-flash");
    expect(body.response_format).toEqual({ type: "json_object" });
    // Reasoning tokens count against max_tokens; "none" leaves the cap for JSON.
    expect(body.reasoning_effort).toBe("none");
    expect(body.messages).toEqual([
      { role: "system", content: "system" },
      { role: "user", content: "user" },
    ]);
  });

  test("a 400 on response_format retries once without it", async () => {
    const { client, calls } = clientWith([response({}, 400), response(successBody)]);

    const result = await client.complete({ system: "system", user: "user" });

    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    const second = JSON.parse(String(calls[1]?.init.body)) as Record<string, unknown>;
    expect(second.response_format).toBeUndefined();
  });

  test("a 400 on reasoning_effort retries without it", async () => {
    const { client, calls } = clientWith([
      response({}, 400),
      response({}, 400),
      response(successBody),
    ]);

    const result = await client.complete({ system: "system", user: "user" });

    expect(result.attempts).toBe(3);
    const last = JSON.parse(String(calls[2]?.init.body)) as Record<string, unknown>;
    expect(last.response_format).toBeUndefined();
    expect(last.reasoning_effort).toBeUndefined();
  });

  test("429 is retried once with 5s + jitter", async () => {
    const { client, calls, sleeps } = clientWith([response({}, 429), response(successBody)]);

    const result = await client.complete({ system: "system", user: "user" });

    expect(result.attempts).toBe(2);
    expect(calls).toHaveLength(2);
    expect(sleeps).toEqual([5000]);
  });

  test("two 5xx responses are a terminal ModelError", async () => {
    const { client, calls } = clientWith([response({}, 500), response({}, 502)]);

    let error: unknown;
    try {
      await client.complete({ system: "system", user: "user" });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).attempts).toBe(2);
    expect(calls).toHaveLength(2);
  });

  test("a response without message content is rejected", async () => {
    const { client } = clientWith([response({ choices: [{ message: {} }], usage: {} })]);

    await expect(client.complete({ system: "system", user: "user" })).rejects.toBeInstanceOf(
      ModelError,
    );
  });

  test("an empty response that hit the token cap is a named failure", async () => {
    const { client } = clientWith([
      response({
        choices: [
          {
            finish_reason: "length",
            message: { role: "assistant", content: "", reasoning_content: "still thinking" },
          },
        ],
        usage: { completion_tokens: 8000 },
      }),
    ]);

    let error: unknown;
    try {
      await client.complete({ system: "system", user: "user" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).message).toContain("token cap");
  });

  test("reasoningEffort off omits the field entirely", async () => {
    const calls: RequestInit[] = [];
    const client = createOpenCodeClient({
      apiKey: "test-key",
      model: "deepseek-v4.1-flash",
      reasoningEffort: "off",
      fetchImpl: async (_input, init) => {
        calls.push(init ?? {});
        return response(successBody);
      },
    });

    await client.complete({ system: "system", user: "user" });

    const body = JSON.parse(String(calls[0]?.body)) as Record<string, unknown>;
    expect(body.reasoning_effort).toBeUndefined();
  });
});
