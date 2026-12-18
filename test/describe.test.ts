import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAction } from "../src/action.ts";
import { run } from "../src/cli.ts";
import { loadConfig, type ShadowConfig } from "../src/config.ts";
import {
  DescribeOutputError,
  askLocal,
  cleanAnswer,
  describeLocal,
  parseDescribeContent,
} from "../src/describe.ts";
import type { PullRequestInfo } from "../src/github.ts";
import type { ModelClient } from "../src/model.ts";
import { commitAll, createCommittedFixtureRepo, git, makeRepo } from "./helpers/repo.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "shadow-describe-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function configWithToolsOff(root: string): ShadowConfig {
  const home = tempHome();
  mkdirSync(join(home, ".config", "shadow"), { recursive: true });
  writeFileSync(
    join(home, ".config", "shadow", "config.yml"),
    [
      "version: 1",
      "tools:",
      "  eslint: off",
      "  biome: off",
      "  ruff: off",
      "  mypy: off",
      "  semgrep: off",
      "  gitleaks: off",
      "",
    ].join("\n"),
  );
  return loadConfig({ cwd: root, home }).config;
}

function recordedModel(file: string): ModelClient {
  const body = JSON.parse(
    readFileSync(join(import.meta.dir, "recorded", file), "utf8"),
  ) as {
    model: string;
    choices: Array<{ message: { content: string } }>;
    usage: { prompt_tokens: number; completion_tokens: number };
  };
  return {
    complete: async () => ({
      content: body.choices[0]?.message.content ?? "",
      usage: { inputTokens: body.usage.prompt_tokens, outputTokens: body.usage.completion_tokens },
      model: body.model,
      attempts: 1,
    }),
  };
}

function prFor(
  repo: { headSha: string; baseSha: string; branch: string },
  body: string,
): PullRequestInfo {
  return {
    owner: "Goutam-11",
    repo: "shadow",
    number: 11,
    state: "open",
    draft: false,
    title: "describe me",
    body,
    headSha: repo.headSha,
    headRef: repo.branch,
    headRepoFullName: "Goutam-11/shadow",
    baseRef: "main",
    baseSha: repo.baseSha,
    authorLogin: "Goutam-11",
    authorType: "User",
  };
}

function commentPayload(body: string): unknown {
  return {
    action: "created",
    repository: { full_name: "Goutam-11/shadow" },
    issue: { number: 11, pull_request: {} },
    comment: {
      body,
      author_association: "OWNER",
      user: { login: "Goutam-11", type: "User" },
    },
    sender: { login: "Goutam-11", type: "User" },
  };
}

describe("describe — F5", () => {
  test("renders the template with one diagram and an empty validation table", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const result = await describeLocal({
      cwd: repo.root,
      config: configWithToolsOff(repo.root),
      modelClient: recordedModel("describe.json"),
    });

    const body = result.out;
    expect(body.startsWith("<!-- shadow:describe -->")).toBe(true);
    expect(body).toContain("# Why");
    expect(body).toContain("# What changed");
    expect(body).toContain("- Moves the manifest write before bake()");
    expect(body).toContain("# Visuals");
    expect(body.match(/```mermaid/g)?.length).toBe(1);
    expect(body).toContain('# Visuals\n\n```mermaid\nflowchart LR');
    expect(body).toContain("# Validation and proof");
    expect(body).toContain("| _to fill_ | _to fill_ | _to fill_ |");
    expect(body).toContain("# Risk and rollback");
    expect(body).toContain("**Risk.**");
    expect(body).toContain("**Rollback.**");
    // The model tried to invent a validation result; it must be ignored.
    expect(body).not.toContain("all pass");
    expect(body).not.toContain("bun test");
    expect(result.output.validation).toEqual([
      { check: "_to fill_", command: "_to fill_", result: "_to fill_" },
    ]);
    expect(result.output.sections.whatChanged).toHaveLength(2);
  });

  test("the pipeline quotes mermaid labels in the describe diagram", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const result = await describeLocal({
      cwd: repo.root,
      config: configWithToolsOff(repo.root),
      modelClient: recordedModel("describe.json"),
    });
    expect(result.output.sections.diagram).toContain('A["install"]');
  });

  test("invalid describe output is a typed failure", () => {
    expect(() => parseDescribeContent(JSON.stringify({ whatChanged: ["x"] }))).toThrow(
      DescribeOutputError,
    );
    expect(() =>
      parseDescribeContent(JSON.stringify({ why: "x", whatChanged: [] })),
    ).toThrow(DescribeOutputError);
  });

  test("a malformed describe response reports stage model", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const fake = new FakeGitHub({
      pr: prFor(repo, "<!-- shadow:describe -->\n# Why\n\nold"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });

    const result = await runAction({
      cwd: repo.root,
      eventName: "issue_comment",
      payload: commentPayload("@shadow describe"),
      config: configWithToolsOff(repo.root),
      client: fake,
      modelClient: {
        complete: async () => ({
          content: "[]",
          usage: { inputTokens: 1, outputTokens: 1 },
          model: "deepseek-v4.1-flash",
          attempts: 1,
        }),
      },
      log: () => {},
    });

    expect(result.code).toBe(1);
    expect(fake.pullRequestBodyUpdates).toBe(0);
    expect(fake.issueComments[0]?.body).toContain("model: describe output must be a JSON object");
  });

  test("the CLI can print the body as JSON", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const home = tempHome();
    const result = await run(["describe", "--format", "json"], {
      cwd: repo.root,
      home,
      modelClient: recordedModel("describe.json"),
    });

    expect(result.code).toBe(0);
    const output = JSON.parse(result.out) as { marker: string; body: string; sections: unknown };
    expect(output.marker).toBe("<!-- shadow:describe -->");
    expect(output.body).toContain("# Validation and proof");
    expect(output.sections).toBeDefined();
  });

  test("--post refuses an empty diff without touching the body", async () => {
    const root = makeRepo();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    const head = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", head]);
    const fake = new FakeGitHub({
      pr: prFor({ headSha: head, baseSha: head, branch: "main" }, "<!-- shadow:describe -->\nold"),
    });
    const home = tempHome();

    const result = await run(["describe", "--post"], {
      cwd: root,
      home,
      modelClient: recordedModel("describe.json"),
      githubClient: fake,
    });

    expect(result.code).toBe(2);
    expect(result.out).toContain("nothing to describe");
    expect(fake.pullRequestBodyUpdates).toBe(0);
  });

  test("--post patches only a shadow-owned PR body", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const home = tempHome();

    const owned = new FakeGitHub({
      pr: prFor(repo, "<!-- shadow:describe -->\n# Why\n\nold"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });
    const updated = await run(["describe", "--post"], {
      cwd: repo.root,
      home,
      modelClient: recordedModel("describe.json"),
      githubClient: owned,
    });
    expect(updated.code).toBe(0);
    expect(owned.pullRequestBodyUpdates).toBe(1);

    const handWritten = new FakeGitHub({
      pr: prFor(repo, "# Why\n\nhand-written body"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });
    const refused = await run(["describe", "--post"], {
      cwd: repo.root,
      home,
      modelClient: recordedModel("describe.json"),
      githubClient: handWritten,
    });
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("without <!-- shadow:describe -->");
    expect(handWritten.pullRequestBodyUpdates).toBe(0);
  });
});

describe("ask", () => {
  test("cleans @-mentions in the model answer", () => {
    expect(cleanAnswer("ping @Goutam-11 now")).toBe("ping @\u200BGoutam-11 now");
  });

  test("answers from the diff", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const result = await askLocal({
      cwd: repo.root,
      config: configWithToolsOff(repo.root),
      modelClient: recordedModel("ask.json"),
      question: "what does add do?",
    });
    expect(result.answer).toContain("computes a sum");
    expect(result.answer).toContain("@\u200BGoutam-11");
  });

  test("the action posts one answer comment", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const fake = new FakeGitHub({
      pr: prFor(repo, "body"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });

    const result = await runAction({
      cwd: repo.root,
      eventName: "issue_comment",
      payload: commentPayload("@shadow ask what does add do?"),
      config: configWithToolsOff(repo.root),
      client: fake,
      modelClient: recordedModel("ask.json"),
      log: () => {},
    });

    expect(result.code).toBe(0);
    expect(fake.issueComments).toHaveLength(1);
    expect(fake.issueComments[0]?.body).toContain("computes a sum");
    expect(fake.issueComments[0]?.body).not.toContain("@Goutam-11");
  });
});

describe("action describe and pr", () => {
  test("@shadow describe patches a shadow-owned body", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const fake = new FakeGitHub({
      pr: prFor(repo, "<!-- shadow:describe -->\n# Why\n\nold"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });

    const result = await runAction({
      cwd: repo.root,
      eventName: "issue_comment",
      payload: commentPayload("@shadow describe"),
      config: configWithToolsOff(repo.root),
      client: fake,
      modelClient: recordedModel("describe.json"),
      log: () => {},
    });

    expect(result.code).toBe(0);
    expect(fake.pullRequestBodyUpdates).toBe(1);
    expect(fake.checkRunCreates).toBe(0);
  });

  test("@shadow describe on an empty diff leaves the body alone", async () => {
    const root = makeRepo();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    const head = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", head]);
    const fake = new FakeGitHub({
      pr: prFor({ headSha: head, baseSha: head, branch: "main" }, "<!-- shadow:describe -->\nold"),
    });

    const result = await runAction({
      cwd: root,
      eventName: "issue_comment",
      payload: commentPayload("@shadow describe"),
      config: configWithToolsOff(root),
      client: fake,
      modelClient: recordedModel("describe.json"),
      log: () => {},
    });

    expect(result.code).toBe(0);
    expect(fake.pullRequestBodyUpdates).toBe(0);
    expect(fake.issueComments[0]?.body).toContain("Nothing reviewable");
  });

  test("@shadow describe refuses a hand-written body before calling the model", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const fake = new FakeGitHub({
      pr: prFor(repo, "# Why\n\nhand-written"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });
    let modelCalls = 0;

    const result = await runAction({
      cwd: repo.root,
      eventName: "issue_comment",
      payload: commentPayload("@shadow describe"),
      config: configWithToolsOff(repo.root),
      client: fake,
      modelClient: {
        complete: async () => {
          modelCalls += 1;
          throw new Error("the model must not run for a hand-written body");
        },
      },
      log: () => {},
    });

    expect(result.code).toBe(0);
    expect(modelCalls).toBe(0);
    expect(fake.pullRequestBodyUpdates).toBe(0);
    expect(fake.issueComments[0]?.body).toContain("not written by shadow");
  });

  test("shadow pr <n> review prints a PR-target report", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const home = tempHome();
    const fake = new FakeGitHub({
      pr: prFor(repo, "body"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });

    const result = await run(["pr", "11", "review", "--format", "json"], {
      cwd: repo.root,
      home,
      modelClient: recordedModel("seeded-bug.json"),
      githubClient: fake,
    });

    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as { target: { mode: string; number: number } };
    expect(report.target.mode).toBe("pr");
    expect(report.target.number).toBe(11);
  });

  test("shadow pr <n> describe --post patches the body", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const home = tempHome();
    const fake = new FakeGitHub({
      pr: prFor(repo, "<!-- shadow:describe -->\nold"),
      files: [{ path: "src/install.ts", status: "modified" }],
    });

    const result = await run(["pr", "11", "describe", "--post"], {
      cwd: repo.root,
      home,
      modelClient: recordedModel("describe.json"),
      githubClient: fake,
    });

    expect(result.code).toBe(0);
    expect(fake.pullRequestBodyUpdates).toBe(1);
  });

  test("@shadow describe and ask honour the shadow:skip label without writing", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const fake = new FakeGitHub({
      pr: {
        ...prFor(repo, "<!-- shadow:describe -->\nold"),
        labels: ["shadow:skip"],
      },
      files: [{ path: "src/install.ts", status: "modified" }],
    });
    const modelClient = {
      complete: async () => {
        throw new Error("the model must not run for a shadow:skip label");
      },
    };

    for (const body of ["@shadow describe", "@shadow ask what changed?"]) {
      const result = await runAction({
        cwd: repo.root,
        eventName: "issue_comment",
        payload: commentPayload(body),
        config: configWithToolsOff(repo.root),
        client: fake,
        modelClient,
        log: () => {},
      });
      expect(result.code).toBe(0);
      expect(result.out).toBe("skipped: shadow:skip label");
    }
    expect(fake.issueComments).toHaveLength(0);
    expect(fake.pullRequestBodyUpdates).toBe(0);
  });
});
