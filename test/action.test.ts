import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CheckReporter,
  decideConclusion,
  parsePriorFindings,
  postLocalReview,
  publishReview,
  routeEvent,
  runAction,
  selectBase,
} from "../src/action.ts";
import { run } from "../src/cli.ts";
import type { ShadowConfig } from "../src/config.ts";
import { loadConfig } from "../src/config.ts";
import type {
  CheckRunInfo,
  IssueComment,
  PullRequestFile,
  PullRequestInfo,
  ReviewComment,
} from "../src/github.ts";
import { createOpenCodeClient, ModelError, type ModelClient } from "../src/model.ts";
import { buildUserPrompt } from "../src/prompt.ts";
import type { DiffFile } from "../src/git.ts";
import {
  findingId,
  type Finding,
  type ReviewReport,
  type Severity,
} from "../src/report.ts";
import { parseModelReview, reindentReplacement } from "../src/review.ts";
import { commitAll, createCommittedFixtureRepo, git, makeRepo } from "./helpers/repo.ts";
import { FakeGitHub } from "./helpers/fake-github.ts";

const recorded = JSON.parse(
  readFileSync(join(import.meta.dir, "recorded", "seeded-bug.json"), "utf8"),
) as unknown;

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), "shadow-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeUserConfig(home: string, runRuff = false): void {
  mkdirSync(join(home, ".config", "shadow"), { recursive: true });
  writeFileSync(
    join(home, ".config", "shadow", "config.yml"),
    [
      "version: 1",
      "tools:",
      "  eslint: off",
      "  biome: off",
      `  ruff: ${runRuff ? "auto" : "off"}`,
      "  mypy: off",
      "  semgrep: off",
      "  gitleaks: off",
      "",
    ].join("\n"),
  );
}

function fixtureConfig(root: string, runRuff = false): ShadowConfig {
  const home = tempHome();
  writeUserConfig(home, runRuff);
  return loadConfig({ cwd: root, home }).config;
}

function recordedClient(body: unknown = recorded): ModelClient {
  return createOpenCodeClient({
    apiKey: "test-key",
    model: "deepseek-v4.1-flash",
    fetchImpl: async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
}

function modelBody(findings: unknown[]): unknown {
  const body = JSON.parse(JSON.stringify(recorded)) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = JSON.parse(body.choices[0]?.message.content ?? "{}") as Record<string, unknown>;
  content.findings = findings;
  body.choices[0] = {
    ...(body.choices[0] ?? {}),
    message: { content: JSON.stringify(content) },
  };
  return body;
}

function modelBodyWithWalkthrough(walkthrough: Record<string, unknown>): unknown {
  const body = JSON.parse(JSON.stringify(recorded)) as {
    choices: Array<{ message: { content: string } }>;
  };
  const content = JSON.parse(body.choices[0]?.message.content ?? "{}") as Record<string, unknown>;
  content.walkthrough = { ...(content.walkthrough as Record<string, unknown>), ...walkthrough };
  body.choices[0] = {
    ...(body.choices[0] ?? {}),
    message: { content: JSON.stringify(content) },
  };
  return body;
}

function modelFinding(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    rule: "logic/ordering",
    severity: "blocker",
    category: "bug",
    path: "src/install.ts",
    line: 42,
    startLine: 42,
    side: "RIGHT",
    title: "Manifest is written after bake() reads it",
    body: "`bake()` reads the manifest before this write. Move the write above the call.",
    evidence: "model: cross-file read of src/bake.ts",
    suggestion: {
      startLine: 42,
      line: 45,
      replacement: "  await writeManifest(name, options.version);\n\n  await bake(name);",
    },
    confidence: "high",
    ...overrides,
  };
}

function prFor(repo: { headSha: string; baseSha: string; branch: string }): PullRequestInfo {
  return {
    owner: "Goutam-11",
    repo: "shadow",
    number: 11,
    state: "open",
    draft: false,
    title: "feat: test the reviewer",
    body: "",
    headSha: repo.headSha,
    headRef: repo.branch,
    headRepoFullName: "Goutam-11/shadow",
    baseRef: "main",
    baseSha: repo.baseSha,
    authorLogin: "Goutam-11",
    authorType: "User",
  };
}

function changedFiles(): PullRequestFile[] {
  return [
    { path: "src/install.ts", status: "modified" },
    { path: "src/bake.ts", status: "modified" },
    { path: "src/bake.py", status: "added" },
    { path: "README.md", status: "added" },
  ];
}

function prPayload(pr: PullRequestInfo): unknown {
  return {
    action: "opened",
    repository: { full_name: `${pr.owner}/${pr.repo}` },
    sender: { login: pr.authorLogin, type: "User" },
    pull_request: {
      number: pr.number,
      draft: pr.draft,
      title: pr.title,
      body: pr.body,
      labels: (pr.labels ?? []).map((name) => ({ name })),
      head: {
        sha: pr.headSha,
        ref: pr.headRef,
        repo: { full_name: pr.headRepoFullName },
      },
      base: { ref: pr.baseRef },
    },
  };
}

async function runFixture(input: {
  repo: ReturnType<typeof createCommittedFixtureRepo>;
  pr?: PullRequestInfo;
  fake: FakeGitHub;
  model?: ModelClient;
  payload?: unknown;
  config?: ShadowConfig;
  checkAppId?: number;
}) {
  const pr = input.pr ?? prFor(input.repo);
  const config = input.config ?? fixtureConfig(input.repo.root);
  return await runAction({
    cwd: input.repo.root,
    eventName: "pull_request",
    payload: input.payload ?? prPayload(pr),
    config,
    ...(input.checkAppId === undefined ? {} : { checkAppId: input.checkAppId }),
    client: input.fake,
    modelClient: input.model ?? recordedClient(),
    log: () => {},
  });
}

function issueComment(id: number, body: string): IssueComment {
  return { id, body, authorLogin: "github-actions[bot]", authorType: "Bot" };
}

function reviewComment(input: {
  id: number;
  path: string;
  line: number | null;
  body: string;
}): ReviewComment {
  return {
    id: input.id,
    path: input.path,
    line: input.line,
    body: input.body,
    commitId: "a".repeat(40),
    inReplyToId: null,
    authorLogin: "github-actions[bot]",
    authorType: "Bot",
  };
}

function priorBody(id: string, severity: Severity, title: string): string {
  return [
    `**${severity} · bug** — ${title}`,
    "",
    "body",
    "",
    `<!-- shadow:f=${id} -->`,
  ].join("\n");
}

describe("phase 3 — event routing (F1/F3)", () => {
  const repo = { headSha: "a".repeat(40), baseSha: "b".repeat(40), branch: "feat/x" };

  test("pull_request opened is a review; synchronize, reopened and ready_for_review too", () => {
    for (const action of ["opened", "synchronize", "reopened", "ready_for_review"]) {
      const payload = prPayload(prFor(repo)) as { action: string };
      payload.action = action;
      expect(routeEvent("pull_request", payload, { skipDrafts: true }).kind).toBe("review");
    }
  });

  test("drafts, skip markers, labels, bots and forks are skipped", () => {
    const payload = prPayload(prFor(repo)) as Record<string, unknown>;
    (payload.pull_request as Record<string, unknown>).draft = true;
    expect(routeEvent("pull_request", payload, { skipDrafts: true })).toMatchObject({ kind: "skip" });
    expect(routeEvent("pull_request", payload, { skipDrafts: false }).kind).toBe("review");

    const marked = prPayload(prFor(repo)) as Record<string, unknown>;
    (marked.pull_request as Record<string, unknown>).body = "please [skip shadow]";
    expect(routeEvent("pull_request", marked, { skipDrafts: true }).kind).toBe("skip");

    const labelled = prPayload(prFor(repo)) as Record<string, unknown>;
    (labelled.pull_request as Record<string, unknown>).labels = [{ name: "shadow:skip" }];
    expect(routeEvent("pull_request", labelled, { skipDrafts: true }).kind).toBe("skip");

    const bot = prPayload(prFor(repo)) as Record<string, unknown>;
    bot.sender = { login: "github-actions[bot]", type: "Bot" };
    expect(routeEvent("pull_request", bot, { skipDrafts: true }).kind).toBe("skip");

    const fork = prPayload(prFor(repo)) as Record<string, unknown>;
    (fork.pull_request as Record<string, unknown>).head = {
      sha: "a".repeat(40),
      repo: { full_name: "stranger/shadow" },
    };
    expect(routeEvent("pull_request", fork, { skipDrafts: true }).kind).toBe("skip");
  });

  test("@shadow commands require an owner/member/collaborator and are self-loop safe", () => {
    const payload = (body: string, association = "OWNER", type = "User") => ({
      action: "created",
      repository: { full_name: "Goutam-11/shadow" },
      issue: { number: 11, pull_request: {} },
      comment: { body, author_association: association, user: { login: "goutam", type } },
      sender: { login: "goutam", type },
    });

    expect(routeEvent("issue_comment", payload("@shadow review"), { skipDrafts: true })).toMatchObject({
      kind: "review",
      force: true,
      number: 11,
    });
    expect(routeEvent("issue_comment", payload("@shadow ask why?"), { skipDrafts: true })).toMatchObject({
      kind: "ask",
      question: "why?",
    });
    expect(
      routeEvent("issue_comment", payload("@shadow ask why does this fail?"), { skipDrafts: true }),
    ).toMatchObject({ kind: "ask", question: "why does this fail?" });
    expect(routeEvent("issue_comment", payload("@shadow describe"), { skipDrafts: true }).kind).toBe("describe");
    expect(routeEvent("issue_comment", payload("plain comment"), { skipDrafts: true }).kind).toBe("skip");
    expect(routeEvent("issue_comment", payload("@shadow review", "NONE"), { skipDrafts: true })).toMatchObject({
      kind: "skip",
      log: "ignored command from goutam (NONE)",
    });
    expect(routeEvent("issue_comment", payload("@shadow review", "OWNER", "Bot"), { skipDrafts: true }).kind).toBe("skip");
  });
});

describe("phase 3 — first review (F1)", () => {
  test("posts a marker walkthrough, one inline suggestion and a shadow check run", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    // Line 45 is unchanged in this fixture (git aligns it with the base), so
    // anchor the suggestion at 42..44, inside the one changed hunk.
    const finding = modelFinding({
      suggestion: {
        startLine: 42,
        line: 44,
        replacement: "  await bake(name);\n\n  await writeManifest(name, options.version);",
      },
    });

    const result = await runFixture({ repo, pr, fake, model: recordedClient(modelBody([finding])) });

    expect(result.code).toBe(0);
    expect(fake.issueComments).toHaveLength(1);
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough.startsWith(`<!-- shadow:review v1 sha=${repo.headSha} -->`)).toBe(true);
    expect(walkthrough).toContain("**shadow**");
    expect(walkthrough).toContain("assets/shadow-icon.svg");
    expect(walkthrough).toContain("```mermaid");
    expect(walkthrough).not.toContain("logic/ordering — ");

    expect(fake.reviewComments).toHaveLength(1);
    const inline = fake.reviewComments[0];
    expect(inline?.body).toContain("```suggestion");
    expect(inline?.body).toContain("<!-- shadow:f=");
    expect(inline?.path).toBe("src/install.ts");
    expect(inline?.line).toBe(44);

    expect(fake.checkRunCreates).toBe(1);
    expect(fake.checkRuns[0]?.status).toBe("completed");
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    expect(fake.annotationCounts().reduce((sum, count) => sum + count, 0)).toBe(1);
  });

  test("the PR title and body reach the prompt as fenced intent", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = {
      ...prFor(repo),
      title: "feat: reorder install",
      body: "This PR bakes before writing the manifest.",
    };
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const captured: string[] = [];
    const model = createOpenCodeClient({
      apiKey: "test-key",
      model: "deepseek-v4.1-flash",
      fetchImpl: async (_url, init) => {
        captured.push(String(init?.body ?? ""));
        return new Response(JSON.stringify(recorded), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    await runFixture({ repo, pr, fake, model });

    const body = captured[0] ?? "";
    expect(body).toContain("<pr_intent>");
    expect(body).toContain("Title: feat: reorder install");
    expect(body).toContain("This PR bakes before writing the manifest.");
    const start = body.indexOf("<pr_intent>");
    const end = body.indexOf("</pr_intent>");
    expect(body.indexOf("bakes before writing")).toBeGreaterThan(start);
    expect(body.indexOf("bakes before writing")).toBeLessThan(end);
  });

  test("the walkthrough shows the model's assessment", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const model = recordedClient(
      modelBodyWithWalkthrough({
        assessment: ["Change: adds a note", "Security: none", "Tests: not run"],
      }),
    );

    await runFixture({ repo, pr, fake, model });

    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("**Assessment**");
    expect(walkthrough).toContain("- **Security:** none");
    expect(walkthrough).toContain("- **Tests:** not run");
  });

  test("a draft PR posts a neutral skipped check and no review comment", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = { ...prFor(repo), draft: true };
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const payload = prPayload(pr) as Record<string, unknown>;
    (payload.pull_request as Record<string, unknown>).draft = true;

    const result = await runFixture({ repo, pr, fake, payload });

    expect(result.code).toBe(0);
    expect(result.out).toContain("draft");
    expect(fake.issueComments).toHaveLength(0);
    expect(fake.checkRunCreates).toBe(1);
    expect(fake.checkRuns[0]?.conclusion).toBe("neutral");
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: skipped");
  });

  test("a skipped draft falls back to a successful commit status when checks are unavailable", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = { ...prFor(repo), draft: true };
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      checksUnavailable: true,
    });
    const payload = prPayload(pr) as Record<string, unknown>;
    (payload.pull_request as Record<string, unknown>).draft = true;

    const result = await runFixture({ repo, pr, fake, payload });

    expect(result.code).toBe(0);
    expect(fake.checkRunCreates).toBe(0);
    expect(fake.commitStatuses.map((status) => status.state)).toEqual(["pending", "success"]);
    expect(fake.commitStatuses.at(-1)?.context).toBe("shadow");
    expect(fake.commitStatuses.at(-1)?.description).toContain("shadow: skipped");
  });

  test("marking a draft ready_for_review updates the skipped check with the review result", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const draft = { ...prFor(repo), draft: true };
    const draftFake = new FakeGitHub({ pr: draft, files: changedFiles() });
    const draftPayload = prPayload(draft) as Record<string, unknown>;
    (draftPayload.pull_request as Record<string, unknown>).draft = true;
    await runFixture({ repo, pr: draft, fake: draftFake, payload: draftPayload });
    expect(draftFake.checkRuns[0]?.conclusion).toBe("neutral");

    const ready = { ...prFor(repo), draft: false };
    const readyFake = new FakeGitHub({
      pr: ready,
      files: changedFiles(),
      checkRuns: draftFake.checkRuns,
    });
    const readyPayload = prPayload(ready) as Record<string, unknown>;
    readyPayload.action = "ready_for_review";
    const result = await runFixture({ repo, pr: ready, fake: readyFake, payload: readyPayload });

    expect(result.code).toBe(0);
    expect(readyFake.checkRunCreates).toBe(0);
    expect(readyFake.checkRuns[0]?.status).toBe("completed");
    expect(readyFake.checkRuns[0]?.conclusion).not.toBe("neutral");
    expect(readyFake.checkRunUpdates.at(-1)?.input.output?.title).not.toBe("shadow: skipped");
  });

  test("everything skipped posts no comment and leaves the check green", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const config = fixtureConfig(repo.root);
    config.review.ignore = ["**"];

    const result = await runFixture({ repo, pr, fake, config });

    expect(result.code).toBe(0);
    expect(result.out).toContain("nothing reviewable");
    expect(fake.issueComments).toHaveLength(0);
    expect(fake.reviewComments).toHaveLength(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });

  test("a clean PR has zero inline comments and a green check", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const clean = modelBody([]);

    const result = await runFixture({ repo, pr, fake, model: recordedClient(clean) });

    expect(result.code).toBe(0);
    expect(fake.issueComments).toHaveLength(1);
    expect(fake.reviewComments).toHaveLength(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });
});

describe("phase 3 — inline chunking and 422 recovery (issue #5)", () => {
  const twoFindings = [
    modelFinding(),
    modelFinding({
      rule: "logic/second",
      severity: "major",
      line: 28,
      startLine: 28,
      title: "Second finding",
      suggestion: { startLine: 28, line: 28, replacement: "  // Second finding." },
    }),
  ];

  function candidate(index: number): Record<string, unknown> {
    // The fixture's changed hunk in src/install.ts is lines 28–44.
    const line = 28 + (index % 17);
    return modelFinding({
      rule: `logic/candidate-${index}`,
      severity: "major",
      line,
      startLine: line,
      title: `Candidate ${index}`,
      body: "candidate body",
      suggestion: { startLine: line, line, replacement: "  await bake(name);" },
    });
  }

  function proseFinding(
    severity: "major" | "minor" | "nit",
    title: string,
  ): Record<string, unknown> {
    return modelFinding({
      rule: `style/${title.toLowerCase().replace(/\s+/g, "-")}`,
      severity,
      line: 28,
      startLine: 28,
      title,
      body: "prose only",
      suggestion: undefined,
    });
  }

  test("a 422 batch falls back to one comment at a time without duplicates", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      reviewPlan: ["422"],
    });

    const result = await runFixture({ repo, pr, fake, model: recordedClient(modelBody(twoFindings)) });

    expect(result.code).toBe(0);
    expect(fake.reviewCalls).toHaveLength(1);
    expect(fake.reviewCalls[0]).toHaveLength(2);
    expect(fake.reviewComments).toHaveLength(2);
    const ids = fake.reviewComments.map((comment) => comment.body.match(/shadow:f=([0-9a-f]{8})/)?.[1]);
    expect(new Set(ids).size).toBe(2);
  });

  test("a partially-applied batch is re-read before the per-comment retry", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      reviewPlan: ["partial"],
      partialCount: 1,
    });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody(twoFindings)) });

    expect(fake.reviewComments).toHaveLength(2);
    expect(new Set(fake.reviewComments.map((comment) => comment.body)).size).toBe(2);
  });

  test("already-posted findings are not duplicated on a re-run", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const firstId = findingId("src/install.ts", "logic/ordering", "Manifest is written after bake() reads it");
    const existing = reviewComment({
      id: 700,
      path: "src/install.ts",
      line: 45,
      body: priorBody(firstId, "blocker", "Manifest is written after bake() reads it"),
    });
    const fake = new FakeGitHub({ pr, files: changedFiles(), reviewComments: [existing] });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody(twoFindings)) });

    const postedIds = fake.reviewComments
      .map((comment) => comment.body.match(/shadow:f=([0-9a-f]{8})/)?.[1])
      .filter((id): id is string => id !== undefined);
    expect(new Set(postedIds).size).toBe(2);
    expect(fake.reviewComments).toHaveLength(2);
    expect(fake.reviewCalls[0]).toHaveLength(1);
  });

  test("when every inline post fails the walkthrough carries the findings and the check fails", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const major = modelFinding({
      rule: "logic/second",
      severity: "major",
      line: 28,
      startLine: 28,
      title: "Second finding",
      suggestion: { startLine: 28, line: 28, replacement: "  // Second finding." },
    });
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      reviewPlan: ["422"],
      commentFailures: ["src/install.ts"],
    });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody([major])) });

    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("could not be posted");
    expect(walkthrough).toContain("Second finding");
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    const failureNotice = fake.issueComments.find((comment) => comment.body.includes("shadow:error"));
    expect(failureNotice?.body).toContain("partial posting");
  });

  test("maxInlineComments=0 posts every finding in the walkthrough and no inline review", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const config = fixtureConfig(repo.root);
    config.budget.maxInlineComments = 0;
    const major = modelFinding({
      rule: "logic/second",
      severity: "major",
      line: 28,
      startLine: 28,
      title: "Second finding",
      suggestion: { startLine: 28, line: 28, replacement: "  // Second finding." },
    });

    const result = await runFixture({
      repo,
      pr,
      fake,
      config,
      model: recordedClient(modelBody([major])),
    });

    expect(result.code).toBe(0);
    expect(fake.reviewCalls).toHaveLength(0);
    expect(fake.reviewComments).toHaveLength(0);
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("more finding");
    expect(walkthrough).toContain("Second finding");
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });

  test("seven inline candidates with the default cap yield five inline and the rest collapsed", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const candidates = Array.from({ length: 7 }, (_, index) => candidate(index));
    const minor = proseFinding("minor", "A minor finding");
    const nit = proseFinding("nit", "A nit finding");

    await runFixture({
      repo,
      pr,
      fake,
      model: recordedClient(modelBody([...candidates, minor, nit])),
    });

    expect(fake.reviewCalls).toHaveLength(1);
    expect(fake.reviewCalls[0]).toHaveLength(5);
    expect(fake.reviewComments).toHaveLength(5);
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("4 more findings (not posted inline)");
    for (const title of ["Candidate 5", "Candidate 6", "A minor finding", "A nit finding"]) {
      expect(walkthrough).toContain(title);
    }
    for (const title of ["Candidate 0", "Candidate 4"]) {
      expect(walkthrough).not.toContain(title);
    }
    // Collapsing an inline comment never hides it from the check run.
    expect(fake.annotationCounts().reduce((sum, count) => sum + count, 0)).toBe(9);
  });

  test("a minor or nit never gets an inline review", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });

    await runFixture({
      repo,
      pr,
      fake,
      model: recordedClient(
        modelBody([proseFinding("minor", "A minor finding"), proseFinding("nit", "A nit finding")]),
      ),
    });

    expect(fake.reviewCalls).toHaveLength(0);
    expect(fake.reviewComments).toHaveLength(0);
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("2 more findings (not posted inline)");
    expect(walkthrough).toContain("A minor finding");
    expect(walkthrough).toContain("A nit finding");
  });

  test("a major without a committable suggestion goes to the walkthrough", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const blocker = modelFinding({
      rule: "logic/blocking",
      title: "A blocker",
    });

    await runFixture({
      repo,
      pr,
      fake,
      model: recordedClient(modelBody([proseFinding("major", "A prose major"), blocker])),
    });

    expect(fake.reviewCalls).toHaveLength(1);
    expect(fake.reviewCalls[0]).toHaveLength(1);
    expect(fake.reviewComments).toHaveLength(1);
    expect(fake.reviewComments[0]?.body).toContain("A blocker");
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("1 more finding (not posted inline)");
    expect(walkthrough).toContain("A prose major");
  });

  test("the model finding cap stays 20 when maxInlineComments is raised", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const config = fixtureConfig(repo.root);
    config.budget.maxInlineComments = 50;
    const candidates = Array.from({ length: 21 }, (_, index) => candidate(index));

    await runFixture({
      repo,
      pr,
      fake,
      config,
      model: recordedClient(modelBody(candidates)),
    });

    expect(fake.reviewCalls).toHaveLength(1);
    expect(fake.reviewCalls[0]).toHaveLength(20);
    expect(fake.reviewComments).toHaveLength(20);
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("1 model finding(s) dropped");
    expect(walkthrough).not.toContain("more finding (not posted inline)");
  });

  test("decideConclusion fails the check when every attempted inline comment failed", () => {
    const decision = decideConclusion({
      report: reportWith([]),
      diagnostics: emptyDiagnostics(),
      inlineAttempted: 2,
      inlineFailures: 2,
    });
    expect(decision.conclusion).toBe("failure");
    expect(decision.title).toContain("posting failed");
  });
});

describe("phase 3 — check runs and failure comments (issue #6)", () => {
  test("an existing check run for the head SHA is patched, never duplicated", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const existing: CheckRunInfo = {
      id: 99,
      name: "shadow",
      status: "in_progress",
      conclusion: null,
      headSha: repo.headSha,
    };
    const fake = new FakeGitHub({ pr, files: changedFiles(), checkRuns: [existing] });

    await runFixture({ repo, pr, fake });

    expect(fake.checkRunCreates).toBe(0);
    expect(fake.checkRunUpdates[0]?.id).toBe(99);
    expect(fake.checkRuns[0]?.status).toBe("completed");
  });

  test("switching fallback to App on an existing SHA creates a fresh run after a foreign PATCH 403", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const foreignApp = { id: 111, slug: "github-actions", name: "GitHub Actions" };
    const ownApp = { id: 222, slug: "shadow-sama-bot", name: "shadow-sama" };
    const foreign: CheckRunInfo = {
      id: 99,
      name: "shadow",
      status: "completed",
      conclusion: "success",
      headSha: repo.headSha,
      app: foreignApp,
    };
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      checkRuns: [foreign],
      app: ownApp,
    });

    const result = await runFixture({ repo, pr, fake });

    expect(result.code).toBe(0);
    expect(fake.checkRunCreates).toBe(1);
    expect(fake.checkRuns.find((run) => run.id === 99)?.conclusion).toBe("success");
    expect(fake.checkRunUpdates.some((update) => update.id === 99)).toBe(false);
    const fresh = fake.checkRuns.find((run) => run.id !== 99);
    expect(fresh?.app?.id).toBe(ownApp.id);
    expect(fresh?.status).toBe("completed");
    expect(fresh?.conclusion).not.toBeNull();
    expect(fake.checkRunUpdates.some((update) => update.id === fresh?.id)).toBe(true);
  });

  test("a known check App id filters out another App's run before PATCH", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const ownApp = { id: 222, slug: "shadow-sama-bot", name: "shadow-sama" };
    const foreignApp = { id: 111, slug: "github-actions", name: "GitHub Actions" };
    const own: CheckRunInfo = {
      id: 50,
      name: "shadow",
      status: "in_progress",
      conclusion: null,
      headSha: repo.headSha,
      app: ownApp,
    };
    const foreign: CheckRunInfo = {
      id: 99,
      name: "shadow",
      status: "completed",
      conclusion: "success",
      headSha: repo.headSha,
      app: foreignApp,
    };
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      checkRuns: [own, foreign],
      app: ownApp,
    });

    await runFixture({ repo, pr, fake, checkAppId: ownApp.id });

    expect(fake.checkRunCreates).toBe(0);
    expect(fake.checkRunUpdates.every((update) => update.id === own.id)).toBe(true);
    expect(fake.checkRuns.find((run) => run.id === 99)?.conclusion).toBe("success");
    expect(fake.checkRuns.find((run) => run.id === 50)?.status).toBe("completed");
  });

  test("a known App id still reuses an unattributed check run", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const ownApp = { id: 222, slug: "shadow-sama-bot", name: "shadow-sama" };
    const existing: CheckRunInfo = {
      id: 50,
      name: "shadow",
      status: "in_progress",
      conclusion: null,
      headSha: repo.headSha,
      app: null,
    };
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      checkRuns: [existing],
      app: ownApp,
    });

    await runFixture({ repo, pr, fake, checkAppId: ownApp.id });

    expect(fake.checkRunCreates).toBe(0);
    expect(fake.checkRunUpdates.some((update) => update.id === 50)).toBe(true);
  });

  test("shadow:skip label skips @shadow review with a neutral check and no comments", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = { ...prFor(repo), labels: ["shadow:skip"] };
    const fake = new FakeGitHub({ pr, files: changedFiles() });

    const pushed = await runFixture({ repo, pr, fake });
    expect(pushed.code).toBe(0);
    expect(pushed.out).toContain("shadow:skip label");
    expect(fake.issueComments).toHaveLength(0);
    expect(fake.reviewComments).toHaveLength(0);
    expect(fake.checkRunCreates).toBe(1);
    expect(fake.checkRuns[0]?.conclusion).toBe("neutral");

    const command = await runAction({
      cwd: repo.root,
      eventName: "issue_comment",
      payload: {
        action: "created",
        repository: { full_name: "Goutam-11/shadow" },
        issue: { number: 11, pull_request: {} },
        comment: {
          body: "@shadow review",
          author_association: "OWNER",
          user: { login: "Goutam-11", type: "User" },
        },
        sender: { login: "Goutam-11", type: "User" },
      },
      config: fixtureConfig(repo.root),
      client: fake,
      modelClient: recordedClient(),
      log: () => {},
    });
    expect(command.code).toBe(0);
    expect(command.out).toContain("shadow:skip label");
    expect(fake.issueComments).toHaveLength(0);
    expect(fake.reviewComments).toHaveLength(0);
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: skipped");
    expect(fake.checkRuns[0]?.conclusion).toBe("neutral");
  });

  test("@shadow review posts a neutral check for closed and bot-authored PRs", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const cases: Array<{ pr: PullRequestInfo; reason: string }> = [
      { pr: { ...prFor(repo), state: "closed" }, reason: "pull request is not open" },
      {
        pr: { ...prFor(repo), authorLogin: "dependabot[bot]", authorType: "Bot" },
        reason: "PR author is a bot",
      },
    ];
    for (const entry of cases) {
      const fake = new FakeGitHub({ pr: entry.pr, files: changedFiles() });
      const result = await runAction({
        cwd: repo.root,
        eventName: "issue_comment",
        payload: {
          action: "created",
          repository: { full_name: "Goutam-11/shadow" },
          issue: { number: 11, pull_request: {} },
          comment: {
            body: "@shadow review",
            author_association: "OWNER",
            user: { login: "Goutam-11", type: "User" },
          },
          sender: { login: "Goutam-11", type: "User" },
        },
        config: fixtureConfig(repo.root),
        client: fake,
        modelClient: recordedClient(),
        log: () => {},
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain(entry.reason);
      expect(fake.issueComments).toHaveLength(0);
      expect(fake.checkRunCreates).toBe(1);
      expect(fake.checkRuns[0]?.conclusion).toBe("neutral");
      expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: skipped");
    }
  });

  test("a failure posts a marker comment and a failed check; the next success resolves it", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });

    const failed = await runFixture({
      repo,
      pr,
      fake,
      model: {
        complete: async () => {
          throw new ModelError("model returned 429 twice", 2, 429);
        },
      },
    });

    expect(failed.code).toBe(1);
    const failure = fake.issueComments.find((comment) => comment.body.startsWith("<!-- shadow:error v1 sha="));
    expect(failure?.body).toContain("shadow could not review this PR");
    expect(failure?.body).toContain("model returned 429 twice");
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");

    const recovered = await runFixture({ repo, pr, fake, model: recordedClient(modelBody([])) });
    expect(recovered.code).toBe(0);
    const resolved = fake.issueComments.find((comment) => comment.body.startsWith("<!-- shadow:error v1 sha="));
    expect(resolved?.body).toContain("shadow recovered");
    expect(resolved?.body).not.toContain("could not review");
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });

  test("a malformed model response is reported as stage model in the comment and check", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const malformed = JSON.parse(JSON.stringify(recorded)) as {
      choices: Array<{ message: { content: string } }>;
    };
    const first = malformed.choices[0];
    if (first !== undefined) {
      first.message.content = JSON.stringify({
        summary: { oneLine: "Malformed output." },
        walkthrough: {},
        findings: "not-an-array",
      });
    }

    const failed = await runFixture({
      repo,
      pr,
      fake,
      model: recordedClient(malformed),
    });

    expect(failed.code).toBe(1);
    const failure = fake.issueComments.find((comment) =>
      comment.body.startsWith("<!-- shadow:error v1 sha="),
    );
    expect(failure?.body).toContain(
      "model: model output findings must be an array",
    );
    const summaries = fake.checkRunUpdates
      .map((update) => update.input.output?.summary ?? "")
      .join("\n");
    expect(summaries).toContain("model: model output findings must be an array");
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
  });

  test("a partial inline failure stays visible after the review", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const major = modelFinding({
      rule: "logic/second",
      severity: "major",
      line: 28,
      startLine: 28,
      title: "Second finding",
      suggestion: { startLine: 28, line: 28, replacement: "  // Second finding." },
    });
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      reviewPlan: ["422"],
      commentFailures: ["src/install.ts"],
    });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody([major])) });

    const failure = fake.issueComments.find((comment) => comment.body.startsWith("<!-- shadow:error v1 sha="));
    expect(failure?.body).toContain("partial posting");
  });

  test("a token without checks:write falls back to a commit status", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles(), checksUnavailable: true });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody([])) });

    expect(fake.checkRuns).toHaveLength(0);
    expect(fake.commitStatuses.map((status) => status.state)).toEqual(["pending", "success"]);
  });
});

describe("phase 3 — suggestion anchors (issue #7)", () => {
  const file: DiffFile = {
    path: "src/x.ts",
    status: "modified",
    additions: 3,
    deletions: 1,
    content: "function f() {\n  if (ok) {\n    call();\n  }\n}\n",
    ranges: [{ start: 2, end: 4 }],
    truncated: false,
    keptLines: 3,
    totalLines: 3,
  };

  function contentWith(suggestion: unknown): string {
    return JSON.stringify({
      summary: { oneLine: "Fix the call." },
      walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", risks: [] },
      findings: [
        {
          rule: "logic/test",
          severity: "major",
          category: "bug",
          path: "src/x.ts",
          line: suggestion === null ? 4 : 3,
          side: "RIGHT",
          title: "Call is wrong",
          body: "why",
          evidence: "model",
          ...(suggestion === null ? {} : { suggestion }),
          confidence: "high",
        },
      ],
    });
  }

  test("reindents an under-indented replacement", () => {
    expect(reindentReplacement("newCall();\nnext();", "    call();")).toBe(
      "    newCall();\n    next();",
    );
  });

  test("refuses a replacement that cannot be reindented safely", () => {
    expect(reindentReplacement("  mixed", "\tindented")).toBeUndefined();
  });

  test("keeps a suggestion whose anchor exists and sits in one hunk", () => {
    const parsed = parseModelReview(
      contentWith({ startLine: 2, line: 3, replacement: "if (ok) {\n  call();" }),
      [file],
      20,
    );
    expect(parsed.findings[0]?.suggestion?.replacement).toBe("  if (ok) {\n    call();");
    expect(parsed.suggestionsDropped).toBe(0);
  });

  test("drops an overlong replacement and keeps the finding as prose", () => {
    const replacement = Array.from({ length: 13 }, (_, index) => `line ${index}`).join("\n");
    const parsed = parseModelReview(
      contentWith({ startLine: 2, line: 3, replacement }),
      [file],
      20,
    );
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
    expect(parsed.suggestionsDropped).toBe(1);
  });

  test("drops a suggestion whose anchor crosses two hunks", () => {
    const split: DiffFile = { ...file, ranges: [{ start: 1, end: 1 }, { start: 3, end: 4 }] };
    const parsed = parseModelReview(
      contentWith({ startLine: 1, line: 3, replacement: "one\ntwo\nthree" }),
      [split],
      20,
    );
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
    expect(parsed.suggestionsDropped).toBe(1);
  });

  test("drops a suggestion anchored past the end of the new file", () => {
    const parsed = parseModelReview(
      contentWith({ startLine: 2, line: 99, replacement: "x" }),
      [file],
      20,
    );
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.suggestion).toBeUndefined();
    expect(parsed.suggestionsDropped).toBe(1);
  });
});

describe("phase 3 — delta re-review and force-push (issue #8, F2)", () => {
  test("selectBase falls back to merge-base..HEAD when the marker SHA is unreachable", () => {
    const root = makeRepo();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
    const base = commitAll(root, "base");
    git(root, ["update-ref", "refs/remotes/origin/main", base]);

    writeFileSync(join(root, "b.ts"), "export const b = 1;\n");
    const abandoned = commitAll(root, "abandoned");

    git(root, ["checkout", "-q", "--orphan", "other"]);
    git(root, ["rm", "-rf", "."]);
    writeFileSync(join(root, "c.ts"), "export const c = 1;\n");
    const rewritten = commitAll(root, "rewritten");

    const result = selectBase({
      cwd: root,
      baseRef: "main",
      headSha: rewritten,
      lastSha: abandoned,
      force: false,
    });
    expect(result.baseRef).toBe("origin/main");
    expect(result.delta).toEqual({ kind: "full", reason: "force-push", since: abandoned });
  });

  test("a fix commit edits the walkthrough in place and replies fixed in <sha>", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    const installPath = join(repo.root, "src/install.ts");
    const before = readFileSync(installPath, "utf8");
    const fixed = before.replace(
      "  // Bake from the manifest.\n  await bake(name); // reads the manifest before it is persisted\n\n  // Persist the manifest after baking.\n  await writeManifest(name, options.version);",
      "  // Persist the manifest before baking.\n  await writeManifest(name, options.version);\n\n  // Bake from the manifest that was just written.\n  await bake(name);",
    );
    expect(fixed).not.toBe(before);
    writeFileSync(installPath, fixed);
    const fixSha = commitAll(repo.root, "fix");
    const fixedPr: PullRequestInfo = { ...pr, headSha: fixSha };

    const priorId = "deadbeef";
    const fake = new FakeGitHub({
      pr: fixedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: 45,
          body: priorBody(priorId, "blocker", "Manifest is written after bake() reads it"),
        }),
        reviewComment({
          id: 502,
          path: "src/bake.py",
          line: 7,
          body: priorBody("feedbeef", "nit", "Untouched prior finding"),
        }),
      ],
    });

    await runFixture({ repo, pr: fixedPr, fake, model: recordedClient(modelBody([])) });

    expect(fake.issueComments).toHaveLength(1);
    const edited = fake.issueComments[0]?.body ?? "";
    expect(edited).toContain(`review v1 sha=${fixSha}`);
    expect(edited).toContain(`Reviewed 1 new commit since \`${repo.headSha.slice(0, 7)}\``);
    expect(fake.replies).toHaveLength(1);
    expect(fake.replies[0]?.commentId).toBe(501);
    expect(fake.replies[0]?.body).toContain(`Fixed in \`${fixSha.slice(0, 7)}\``);
    // unmodified file => not re-checked => no false "fixed" claim
    expect(fake.replies.some((reply) => reply.commentId === 502)).toBe(false);
  });

  test("a touched file with an unchanged anchor keeps the prior blocker open and claims no fix", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    writeFileSync(
      join(repo.root, "src/install.ts"),
      `${readFileSync(join(repo.root, "src/install.ts"), "utf8")}\n// unrelated edit below the anchor\n`,
    );
    const editSha = commitAll(repo.root, "unrelated edit");
    const editedPr: PullRequestInfo = { ...pr, headSha: editSha };

    const fake = new FakeGitHub({
      pr: editedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: 45,
          body: priorBody("deadbeef", "blocker", "Manifest is written after bake() reads it"),
        }),
      ],
    });

    const result = await runFixture({
      repo,
      pr: editedPr,
      fake,
      model: recordedClient(modelBody([])),
    });

    expect(result.code).toBe(0);
    expect(fake.replies).toHaveLength(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: 1 blocker");
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("still open from a prior review");
    expect(walkthrough).toContain("src/install.ts:45");
  });

  test("an unrelated push keeps a prior blocker on the check", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    writeFileSync(
      join(repo.root, "src/bake.ts"),
      `${readFileSync(join(repo.root, "src/bake.ts"), "utf8")}\n// unrelated push\n`,
    );
    const pushSha = commitAll(repo.root, "unrelated push");
    const pushedPr: PullRequestInfo = { ...pr, headSha: pushSha };

    const fake = new FakeGitHub({
      pr: pushedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: 45,
          body: priorBody("deadbeef", "blocker", "Manifest is written after bake() reads it"),
        }),
      ],
    });

    const result = await runFixture({
      repo,
      pr: pushedPr,
      fake,
      model: recordedClient(modelBody([])),
    });

    expect(result.code).toBe(0);
    expect(fake.replies).toHaveLength(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: 1 blocker");
    const walkthrough = fake.issueComments[0]?.body ?? "";
    expect(walkthrough).toContain("still open from a prior review");
    expect(walkthrough).toContain("src/install.ts:45");
  });

  test("a skipped-only delta still gates on a carried prior blocker", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    writeFileSync(join(repo.root, "src/bake.ts"), "// skipped-only change\n");
    const pushSha = commitAll(repo.root, "skipped-only change");
    const pushedPr: PullRequestInfo = { ...pr, headSha: pushSha };
    const config = fixtureConfig(repo.root);
    config.review.ignore = ["**/*"];

    const fake = new FakeGitHub({
      pr: pushedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: 45,
          body: priorBody("deadbeef", "blocker", "Manifest is written after bake() reads it"),
        }),
      ],
    });

    const result = await runFixture({
      repo,
      pr: pushedPr,
      fake,
      model: recordedClient(modelBody([])),
      config,
    });

    expect(result.code).toBe(0);
    expect(fake.replies).toHaveLength(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: 1 blocker");
    expect(fake.issueComments[0]?.body).toContain("1 blocker");
  });

  test("an outdated prior comment with no anchor gates without a line-1 annotation", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    writeFileSync(
      join(repo.root, "src/bake.ts"),
      `${readFileSync(join(repo.root, "src/bake.ts"), "utf8")}\n// unrelated push\n`,
    );
    const pushSha = commitAll(repo.root, "unrelated push");
    const pushedPr: PullRequestInfo = { ...pr, headSha: pushSha };

    const fake = new FakeGitHub({
      pr: pushedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: null,
          body: priorBody("deadbeef", "blocker", "Manifest is written after bake() reads it"),
        }),
      ],
    });

    const result = await runFixture({
      repo,
      pr: pushedPr,
      fake,
      model: recordedClient(modelBody([])),
    });

    expect(result.code).toBe(0);
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
    expect(fake.checkRunUpdates.at(-1)?.input.output?.title).toBe("shadow: 1 blocker");
    expect(fake.annotationCounts()).toEqual([]);
    expect(fake.issueComments[0]?.body).toContain("src/install.ts (anchor unknown)");
  });

  test("an existence-check error does not fail the completed review", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    const installPath = join(repo.root, "src/install.ts");
    const before = readFileSync(installPath, "utf8");
    writeFileSync(
      installPath,
      before.replace(
        "  // Bake from the manifest.\n  await bake(name); // reads the manifest before it is persisted\n\n  // Persist the manifest after baking.\n  await writeManifest(name, options.version);",
        "  // Persist the manifest before baking.\n  await writeManifest(name, options.version);\n\n  // Bake from the manifest that was just written.\n  await bake(name);",
      ),
    );
    const fixSha = commitAll(repo.root, "fix");
    const fixedPr: PullRequestInfo = { ...pr, headSha: fixSha };

    const fake = new FakeGitHub({
      pr: fixedPr,
      files: changedFiles(),
      issueComments: [
        issueComment(50, `<!-- shadow:review v1 sha=${repo.headSha} -->\n## shadow review — 1 blocker`),
      ],
      reviewComments: [
        reviewComment({
          id: 501,
          path: "src/install.ts",
          line: 45,
          body: priorBody("deadbeef", "blocker", "Manifest is written after bake() reads it"),
        }),
      ],
      fileExists: () => {
        throw new Error("GitHub API unavailable");
      },
    });

    const result = await runFixture({
      repo,
      pr: fixedPr,
      fake,
      model: recordedClient(modelBody([])),
    });

    expect(result.code).toBe(0);
    expect(fake.replies).toHaveLength(0);
    expect(fake.issueComments[0]?.body).toContain("shadow review");
    expect(fake.issueComments[0]?.body).not.toContain("could not review");
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });

  test("the latest marker comment is updated when stale markers exist", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const stale = `<!-- shadow:review v1 sha=${"a".repeat(40)} -->\nold`;
    const fake = new FakeGitHub({
      pr,
      files: changedFiles(),
      issueComments: [issueComment(50, stale), issueComment(51, `<!-- shadow:review v1 sha=${"b".repeat(40)} -->\nnew`)],
    });

    await runFixture({ repo, pr, fake, model: recordedClient(modelBody([])) });

    expect(fake.issueComments).toHaveLength(2);
    expect(fake.issueComments[0]?.body).toBe(stale);
    expect(fake.issueComments[1]?.body).toContain("## shadow review");
    expect(fake.issueComments[1]?.body).toContain(`sha=${repo.headSha}`);
  });

  test("a force-push reviews the full diff and says so without claiming fixed", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);

    git(repo.root, ["checkout", "-q", "-b", "rewritten", repo.baseSha]);
    writeFileSync(join(repo.root, "src/install.ts"), "export const rewritten = true;\n");
    const rewrittenSha = commitAll(repo.root, "rewrite");
    const rewrittenPr: PullRequestInfo = { ...pr, headSha: rewrittenSha, headRef: "rewritten" };

    const fake = new FakeGitHub({
      pr: rewrittenPr,
      files: [{ path: "src/install.ts", status: "added" }],
      issueComments: [
        issueComment(60, `<!-- shadow:review v1 sha=${repo.headSha} -->\nold`),
      ],
    });

    await runFixture({ repo, pr: rewrittenPr, fake, model: recordedClient(modelBody([])) });

    const body = fake.issueComments[0]?.body ?? "";
    expect(body).toContain("not an ancestor of HEAD (force-push)");
    expect(body).toContain("Reviewed the full merge-base diff");
    expect(fake.replies).toHaveLength(0);
  });

  test("an empty changed-range set never claims a fix", async () => {
    const root = makeRepo();
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const fake = new FakeGitHub({
      pr: prFor({ headSha: "a".repeat(40), baseSha: "b".repeat(40), branch: "feat/x" }),
    });
    const prior = reviewComment({
      id: 501,
      path: "src/install.ts",
      line: 45,
      body: priorBody("deadbeef", "blocker", "Manifest order"),
    });

    await publishReview({
      client: fake,
      owner: "Goutam-11",
      repo: "shadow",
      number: 11,
      headSha: "a".repeat(40),
      config: fixtureConfig(root),
      report: reportWith([]),
      delta: { kind: "delta", commits: 1, since: "b".repeat(40) },
      existingIssueComments: [],
      reviewComments: [prior],
      priorFindings: parsePriorFindings([prior]),
      changedRanges: [],
      log: () => {},
    });

    expect(fake.replies).toHaveLength(0);
  });

  test("prior findings are bounded and fed to the prompt by stable id", () => {
    const comments: ReviewComment[] = Array.from({ length: 30 }, (_, index) =>
      reviewComment({
        id: index + 1,
        path: "src/install.ts",
        line: 42,
        body: priorBody(`f${String(index).padStart(7, "0")}`, "major", `Prior ${index}`),
      }),
    );
    const prior = parsePriorFindings(comments);
    expect(prior).toHaveLength(20);
    expect(prior.map((item) => item.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `f${String(index + 10).padStart(7, "0")}`),
    );
    expect(prior.some((item) => item.id === "f0000000")).toBe(false);

    const prompt = buildUserPrompt({
      files: [],
      skipped: [],
      truncated: [],
      toolFindings: [],
      toolNotes: [],
      instructions: "",
      maxFindings: 20,
      priorFindings: prior,
    });
    expect(prompt).toContain("<prior_findings>");
    expect(prompt).toContain(`id=${prior[0]?.id}`);
    expect(prompt.match(/- id=/g)?.length).toBe(20);
  });
});

describe("phase 3 — check annotations (issue #9)", () => {
  test("annotations are chunked at 50 and the check still completes", async () => {
    const fake = new FakeGitHub({
      pr: prFor({ headSha: "a".repeat(40), baseSha: "b".repeat(40), branch: "feat/x" }),
    });
    const reporter = await CheckReporter.open(fake, "Goutam-11", "shadow", "a".repeat(40), () => {});
    const annotations = Array.from({ length: 51 }, (_, index) => ({
      path: "src/install.ts",
      startLine: index + 1,
      endLine: index + 1,
      annotationLevel: "warning" as const,
      message: `finding ${index}`,
    }));

    await reporter.complete({
      conclusion: "success",
      title: "shadow: clean",
      summary: "no findings",
      annotations,
    });

    expect(fake.annotationCounts()).toEqual([50, 1]);
    expect(fake.checkRuns[0]?.conclusion).toBe("success");
  });

  test("only paths present at the head SHA are annotated", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({
      pr,
      files: [{ path: "src/bake.ts", status: "modified" }],
    });

    await runFixture({ repo, pr, fake });

    expect(fake.annotationCounts().reduce((sum, count) => sum + count, 0)).toBe(0);
  });

  test("every enabled tool crashing fails the check even with no findings", () => {
    const decision = decideConclusion({
      report: reportWith([]),
      diagnostics: {
        outcomes: [
          { name: "ruff", status: "failed", detail: "crashed", findings: 0 },
          { name: "semgrep", status: "failed", detail: "crashed", findings: 0 },
        ],
        attempted: [
          { name: "ruff", status: "failed", detail: "crashed", findings: 0 },
          { name: "semgrep", status: "failed", detail: "crashed", findings: 0 },
        ],
        allAttemptedFailed: true,
        suggestionsDropped: 0,
        changedPaths: [],
        changedRanges: [],
      },
      inlineAttempted: 0,
      inlineFailures: 0,
    });

    expect(decision.conclusion).toBe("failure");
    expect(decision.summary).toContain("ruff, semgrep");
  });
});

describe("phase 3 — local review --post (F4/D22)", () => {
  test("posts the local report to the branch's open PR", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const home = tempHome();
    writeUserConfig(home);

    const result = await run(["review", "--format", "json", "--post"], {
      cwd: repo.root,
      home,
      modelClient: recordedClient(),
      githubClient: fake,
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ version: 1, target: { mode: "local" } });
    expect(fake.issueComments).toHaveLength(1);
    expect(fake.issueComments[0]?.body).toContain("<!-- shadow:review v1 sha=");
    expect(fake.reviewComments.length).toBeGreaterThanOrEqual(1);
    expect(fake.checkRuns[0]?.status).toBe("completed");
  });

  test("local --post fails the check when every local tool crashed", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = prFor(repo);
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const report = reportWith([]);
    report.target = { ...report.target, headSha: pr.headSha };
    const crashed = { name: "tsc" as const, status: "failed" as const, detail: "crashed", findings: 0 };

    const result = await postLocalReview({
      client: fake,
      cwd: repo.root,
      config: fixtureConfig(repo.root),
      report,
      remote: { owner: "Goutam-11", repo: "shadow" },
      pr,
      diagnostics: {
        outcomes: [crashed],
        attempted: [crashed],
        allAttemptedFailed: true,
        suggestionsDropped: 0,
        changedPaths: [],
        changedRanges: [],
      },
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain("tools crashed");
    expect(fake.checkRuns[0]?.conclusion).toBe("failure");
  });

  test("refuses to post when the local HEAD is not the PR head", async () => {
    const repo = createCommittedFixtureRepo();
    cleanups.push(repo.cleanup);
    const pr = { ...prFor(repo), headSha: "f".repeat(40) };
    const fake = new FakeGitHub({ pr, files: changedFiles() });
    const home = tempHome();
    writeUserConfig(home);

    const result = await run(["review", "--format", "json", "--post"], {
      cwd: repo.root,
      home,
      modelClient: recordedClient(),
      githubClient: fake,
    });

    expect(result.code).toBe(2);
    expect(result.out).toContain("is not the PR head");
    expect(fake.issueComments).toHaveLength(0);
  });
});

function emptyDiagnostics() {
  return {
    outcomes: [],
    attempted: [],
    allAttemptedFailed: false,
    suggestionsDropped: 0,
    changedPaths: [],
    changedRanges: [],
  };
}

function reportWith(findings: Finding[]): ReviewReport {
  return {
    version: 1,
    tool: { name: "shadow", version: "1.0.2" },
    target: { mode: "local", headSha: "a".repeat(40), baseRef: "main", mergeBase: "b".repeat(40) },
    generatedAt: new Date().toISOString(),
    model: null,
    diff: { filesReviewed: 1, filesSkipped: [], truncated: [] },
    summary: {
      verdict: findings.some((finding) => finding.severity === "blocker") ? "request_changes" : "comment",
      oneLine: "test",
      effort: 1,
      risk: "low",
      counts: { blocker: 0, major: 0, minor: 0, nit: 0 },
    },
    walkthrough: { files: [], diagram: "flowchart LR\n  A --> B", risks: [] },
    findings,
  };
}
