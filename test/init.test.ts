import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { INIT_REVIEW_TEMPLATE, INIT_WORKFLOW_TEMPLATE } from "../src/cli/templates.ts";
import { loadConfig } from "../src/config.ts";

const roots: string[] = [];

function scratch(): { root: string; cwd: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "shadow-init-"));
  roots.push(root);
  const cwd = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  return { root, cwd, home };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function parseWorkflow(text: string): {
  name?: string;
  on?: {
    pull_request?: { types?: string[] };
    issue_comment?: { types?: string[] };
  };
  jobs?: {
    shadow?: {
      permissions?: Record<string, string>;
      uses?: string;
      secrets?: string;
    };
  };
} {
  const yaml = (Bun as unknown as { YAML?: { parse(text: string): unknown } }).YAML;
  if (yaml === undefined) throw new Error("Bun.YAML is not available");
  return yaml.parse(text) as {
    name?: string;
    on?: {
      pull_request?: { types?: string[] };
      issue_comment?: { types?: string[] };
    };
    jobs?: {
      shadow?: {
        permissions?: Record<string, string>;
        uses?: string;
        secrets?: string;
      };
    };
  };
}

describe("shadow init", () => {
  test("writes both files in an empty repo, prints next steps, and generates valid YAML", async () => {
    const { cwd, home } = scratch();
    const result = await run(["init"], { cwd, home });

    expect(result.code).toBe(0);
    expect(result.out).toContain("wrote .review.yml");
    expect(result.out).toContain("wrote .github/workflows/shadow.yml");
    expect(result.out).toContain("gh secret set OPENCODE_API_KEY");
    expect(result.out).toContain("SHADOW_APP_ID");
    expect(result.out).toContain("SHADOW_APP_PRIVATE_KEY");
    expect(result.out).toContain("gh label create shadow:skip");

    const review = readFileSync(join(cwd, ".review.yml"), "utf8");
    const workflow = readFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "utf8");
    expect(review).toBe(INIT_REVIEW_TEMPLATE);
    expect(workflow).toBe(INIT_WORKFLOW_TEMPLATE);

    const config = loadConfig({ cwd, home }).config;
    expect(config.version).toBe(1);
    expect(config.model).toBe("deepseek-v4.1-flash");
    expect(config.review.context).toBe("off");

    const parsed = parseWorkflow(workflow);
    expect(parsed.name).toBe("shadow");
    expect(parsed.on?.pull_request?.types).toEqual([
      "opened",
      "synchronize",
      "reopened",
      "ready_for_review",
    ]);
    expect(parsed.on?.issue_comment?.types).toEqual(["created"]);
    expect(parsed.jobs?.shadow?.permissions).toEqual({
      contents: "read",
      "pull-requests": "write",
      issues: "write",
      checks: "write",
      statuses: "write",
    });
    expect(parsed.jobs?.shadow?.uses).toBe(
      "Goutam-11/shadow/.github/workflows/review.yml@v1",
    );
    expect(parsed.jobs?.shadow?.secrets).toBe("inherit");
  });

  test("--config-only and --workflow-only write only the selected file", async () => {
    const configOnly = scratch();
    const configResult = await run(["init", "--config-only"], configOnly);
    expect(configResult.code).toBe(0);
    expect(existsSync(join(configOnly.cwd, ".review.yml"))).toBe(true);
    expect(existsSync(join(configOnly.cwd, ".github", "workflows", "shadow.yml"))).toBe(false);
    expect(configResult.out).not.toContain("wrote .github/workflows/shadow.yml");

    const workflowOnly = scratch();
    const workflowResult = await run(["init", "--workflow-only"], workflowOnly);
    expect(workflowResult.code).toBe(0);
    expect(existsSync(join(workflowOnly.cwd, ".review.yml"))).toBe(false);
    expect(existsSync(join(workflowOnly.cwd, ".github", "workflows", "shadow.yml"))).toBe(true);
    expect(workflowResult.out).not.toContain("wrote .review.yml");

    const both = await run(["init", "--config-only", "--workflow-only"], scratch());
    expect(both.code).toBe(2);
    expect(both.out).toContain("cannot be used together");
  });

  test("refuses to overwrite without --force and is idempotent with --force", async () => {
    const { cwd, home } = scratch();
    await run(["init"], { cwd, home });
    writeFileSync(join(cwd, ".review.yml"), "# hand-edited sentinel\n");
    writeFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "# workflow sentinel\n");

    const refused = await run(["init"], { cwd, home });
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("refusing to overwrite");
    expect(refused.out).toContain("--force");
    expect(readFileSync(join(cwd, ".review.yml"), "utf8")).toBe("# hand-edited sentinel\n");
    expect(readFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "utf8")).toBe(
      "# workflow sentinel\n",
    );

    const forced = await run(["init", "--force"], { cwd, home });
    expect(forced.code).toBe(0);
    expect(readFileSync(join(cwd, ".review.yml"), "utf8")).toBe(INIT_REVIEW_TEMPLATE);
    expect(readFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "utf8")).toBe(
      INIT_WORKFLOW_TEMPLATE,
    );

    const again = await run(["init", "--force"], { cwd, home });
    expect(again.code).toBe(0);
    expect(readFileSync(join(cwd, ".review.yml"), "utf8")).toBe(INIT_REVIEW_TEMPLATE);
    expect(readFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "utf8")).toBe(
      INIT_WORKFLOW_TEMPLATE,
    );
  });

  test("--dry-run prints the files and next steps without touching disk", async () => {
    const { cwd, home } = scratch();
    const result = await run(["init", "--dry-run"], { cwd, home });

    expect(result.code).toBe(0);
    expect(result.out).toContain("dry run — no files written");
    expect(result.out).toContain("--- .review.yml ---");
    expect(result.out).toContain("--- .github/workflows/shadow.yml ---");
    expect(result.out).toContain("version: 1");
    expect(result.out).toContain("uses: Goutam-11/shadow/.github/workflows/review.yml@v1");
    expect(result.out).toContain("gh secret set OPENCODE_API_KEY");
    expect(result.out).toContain("gh label create shadow:skip");
    expect(existsSync(join(cwd, ".review.yml"))).toBe(false);
    expect(existsSync(join(cwd, ".github", "workflows", "shadow.yml"))).toBe(false);
  });

  test("--dry-run (with --force) previews an overwrite and writes nothing", async () => {
    const { cwd, home } = scratch();
    await run(["init"], { cwd, home });
    const result = await run(["init", "--force", "--dry-run"], { cwd, home });

    expect(result.code).toBe(0);
    expect(result.out).toContain("dry run — no files written");
    expect(readFileSync(join(cwd, ".review.yml"), "utf8")).toBe(INIT_REVIEW_TEMPLATE);
    expect(readFileSync(join(cwd, ".github", "workflows", "shadow.yml"), "utf8")).toBe(
      INIT_WORKFLOW_TEMPLATE,
    );
  });

  test("rolls back earlier files when a later target cannot be written", async () => {
    const { cwd, home } = scratch();
    writeFileSync(join(cwd, ".review.yml"), "# sentinel\n");
    writeFileSync(join(cwd, ".github"), "not a directory\n");

    const result = await run(["init", "--force"], { cwd, home });

    expect(result.code).toBe(2);
    expect(result.out).toContain("could not write init files");
    expect(readFileSync(join(cwd, ".review.yml"), "utf8")).toBe("# sentinel\n");
    expect(readFileSync(join(cwd, ".github"), "utf8")).toBe("not a directory\n");
    expect(existsSync(join(cwd, ".github", "workflows", "shadow.yml"))).toBe(false);
  });

  test("refuses a target that is a directory even with --force", async () => {
    const { cwd, home } = scratch();
    mkdirSync(join(cwd, ".review.yml"));

    const result = await run(["init", "--force"], { cwd, home });

    expect(result.code).toBe(2);
    expect(result.out).toContain("cannot overwrite target(s) that are not regular files");
    expect(existsSync(join(cwd, ".github", "workflows", "shadow.yml"))).toBe(false);
  });

  test("rejects unknown flags, positional arguments, and supports --help", async () => {
    const { cwd, home } = scratch();
    expect((await run(["init", "--wat"], { cwd, home })).code).toBe(2);
    expect((await run(["init", "please"], { cwd, home })).code).toBe(2);

    const help = await run(["init", "--help"], { cwd, home });
    expect(help.code).toBe(0);
    for (const flag of ["--config-only", "--workflow-only", "--force", "--dry-run"]) {
      expect(help.out).toContain(flag);
    }
  });

  test("the generated workflow matches docs/SETUP.md", () => {
    const setup = readFileSync(join(import.meta.dir, "..", "docs", "SETUP.md"), "utf8");
    expect(setup).toContain(INIT_WORKFLOW_TEMPLATE.trimEnd());
  });

  test("docs/.review.example.yml loads and covers the full reference keys", () => {
    const reference = readFileSync(
      join(import.meta.dir, "..", "docs", ".review.example.yml"),
      "utf8",
    );
    expect(reference).toContain("allowEnv:");
    expect(reference).toContain("paths:");
    expect(reference).toContain("testCommand:");
    expect(reference).toContain("contextTokens:");
    expect(reference).toContain("feedback:");

    const { cwd, home } = scratch();
    writeFileSync(join(cwd, ".review.yml"), reference);
    const config = loadConfig({ cwd, home }).config;
    expect(config.review.allowEnv).toBe(false);
    expect(config.review.paths["src/api/**"]?.instructions).toContain("compatibility");
    expect(config.tools.testCommand).toBe("bun test");
    expect(config.budget.contextTokens).toBe(15000);
    expect(config.feedback).toHaveLength(1);
    expect(config.feedback[0]?.path).toBe("src/report/format.ts");
  });
});
