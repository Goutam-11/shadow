import { describe, expect, test } from "bun:test";
import {
  GITHUB_API_VERSION,
  GitHubError,
  createGitHubClient,
  type CheckAnnotation,
} from "../src/github.ts";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function clientWith(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  calls: RecordedCall[] = [],
) {
  const client = createGitHubClient({
    token: "test-token",
    log: () => {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [
          key.toLowerCase(),
          value,
        ]),
      );
      const call: RecordedCall = {
        url,
        method: init?.method ?? "GET",
        headers,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      return await handler(call);
    },
  });
  return { client, calls };
}

describe("github client", () => {
  test("sends the bearer token, pinned API version and identifying user agent", async () => {
    const { client, calls } = clientWith(() =>
      jsonResponse({
        number: 11,
        state: "open",
        draft: false,
        title: "t",
        body: "",
        head: { sha: "a".repeat(40), ref: "feat/x", repo: { full_name: "Goutam-11/shadow" } },
        base: { sha: "b".repeat(40), ref: "main" },
        user: { login: "Goutam-11", type: "User" },
      }),
    );

    await client.getPullRequest("Goutam-11", "shadow", 11);

    expect(calls[0]?.headers.authorization).toBe("Bearer test-token");
    expect(calls[0]?.headers["x-github-api-version"]).toBe(GITHUB_API_VERSION);
    expect(calls[0]?.headers["user-agent"]).toMatch(/^shadow\//);
  });

  test("paginates issue comments until a short page", async () => {
    const first = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      body: `comment ${index}`,
      user: { login: "github-actions[bot]", type: "Bot" },
    }));
    const second = [{ id: 101, body: "last", user: { login: "github-actions[bot]", type: "Bot" } }];
    const { client, calls } = clientWith((call) => {
      const page = new URL(call.url).searchParams.get("page");
      return jsonResponse(page === "1" ? first : second);
    });

    const comments = await client.listIssueComments("Goutam-11", "shadow", 11);

    expect(comments).toHaveLength(101);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.url).toContain("page=2");
  });

  test("maps a multi-line suggestion to start_line and start_side", async () => {
    const { client, calls } = clientWith(() => jsonResponse({ id: 1 }, 200));

    await client.createReview("Goutam-11", "shadow", 11, {
      commitId: "c".repeat(40),
      body: "",
      comments: [
        {
          path: "src/install.ts",
          line: 45,
          side: "RIGHT",
          startLine: 42,
          startSide: "RIGHT",
          body: "comment",
        },
      ],
    });

    expect(calls[0]?.body).toMatchObject({
      commit_id: "c".repeat(40),
      event: "COMMENT",
      comments: [
        {
          path: "src/install.ts",
          line: 45,
          side: "RIGHT",
          start_line: 42,
          start_side: "RIGHT",
        },
      ],
    });
  });

  test("a 422 is a typed GitHubError so the caller can fall back per comment", async () => {
    const { client } = clientWith(() => jsonResponse({ message: "Unprocessable" }, 422));

    const failure = client.createReview("Goutam-11", "shadow", 11, {
      commitId: "c".repeat(40),
      body: "",
      comments: [],
    });

    let caught: unknown;
    try {
      await failure;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubError);
    expect((caught as GitHubError).status).toBe(422);
  });

  test("check-run annotations are sent as start_line/end_line/annotation_level", async () => {
    const annotations: CheckAnnotation[] = [
      {
        path: "src/install.ts",
        startLine: 42,
        endLine: 45,
        annotationLevel: "failure",
        title: "Manifest order",
        message: "why",
      },
    ];
    const { client, calls } = clientWith(() =>
      jsonResponse({ id: 7, name: "shadow", status: "in_progress", conclusion: null, head_sha: "a".repeat(40) }),
    );

    await client.createCheckRun("Goutam-11", "shadow", {
      name: "shadow",
      headSha: "a".repeat(40),
      status: "in_progress",
      output: { title: "t", summary: "s", annotations },
    });

    expect(calls[0]?.body).toMatchObject({
      name: "shadow",
      head_sha: "a".repeat(40),
      status: "in_progress",
      output: {
        annotations: [
          {
            path: "src/install.ts",
            start_line: 42,
            end_line: 45,
            annotation_level: "failure",
          },
        ],
      },
    });
  });

  test("fileExistsAtRef treats a 404 as false and a 200 as true", async () => {
    const { client } = clientWith((call) =>
      call.url.includes("missing") ? jsonResponse({}, 404) : jsonResponse({ type: "file" }),
    );

    expect(await client.fileExistsAtRef("Goutam-11", "shadow", "src/present.ts", "a".repeat(40))).toBe(true);
    expect(await client.fileExistsAtRef("Goutam-11", "shadow", "missing.ts", "a".repeat(40))).toBe(false);
  });

  test("a 403 on check-run creation is recognised as checks-unavailable", async () => {
    const { client } = clientWith(() =>
      jsonResponse({ message: "Resource not accessible by integration" }, 403),
    );

    const failure = client.createCheckRun("Goutam-11", "shadow", {
      name: "shadow",
      headSha: "a".repeat(40),
      status: "in_progress",
    });

    let caught: unknown;
    try {
      await failure;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitHubError);
    expect((caught as GitHubError).isChecksUnavailable).toBe(true);
  });

  test("a commit status carries the fallback context and state", async () => {
    const { client, calls } = clientWith(() => jsonResponse({}));

    await client.createCommitStatus("Goutam-11", "shadow", "a".repeat(40), {
      state: "failure",
      context: "shadow",
      description: "1 blocker",
    });

    expect(calls[0]?.url).toContain(`/statuses/${"a".repeat(40)}`);
    expect(calls[0]?.body).toMatchObject({ state: "failure", context: "shadow", description: "1 blocker" });
  });

  test("maps PR label names and check-run app identity", async () => {
    const prClient = clientWith(() =>
      jsonResponse({
        number: 11,
        state: "open",
        draft: false,
        title: "t",
        body: "",
        labels: [{ name: "shadow:skip" }, { name: 7 }, null],
        head: { sha: "a".repeat(40), ref: "feat/x", repo: { full_name: "Goutam-11/shadow" } },
        base: { sha: "b".repeat(40), ref: "main" },
        user: { login: "Goutam-11", type: "User" },
      }),
    );
    const pr = await prClient.client.getPullRequest("Goutam-11", "shadow", 11);
    expect(pr.labels).toEqual(["shadow:skip"]);

    const checkClient = clientWith(() =>
      jsonResponse({
        check_runs: [
          {
            id: 7,
            name: "shadow",
            status: "completed",
            conclusion: "success",
            head_sha: "a".repeat(40),
            app: { id: 222, slug: "shadow-sama-bot", name: "shadow-sama" },
          },
          {
            id: 8,
            name: "shadow",
            status: "completed",
            conclusion: "success",
            head_sha: "a".repeat(40),
            app: null,
          },
        ],
      }),
    );
    const runs = await checkClient.client.listCheckRuns("Goutam-11", "shadow", "a".repeat(40));
    expect(runs[0]?.app).toEqual({ id: 222, slug: "shadow-sama-bot", name: "shadow-sama" });
    expect(runs[1]?.app).toBeNull();
  });
});
