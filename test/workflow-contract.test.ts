import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TOOL_PINS } from "../src/tools.ts";
import { resolve } from "../src/tools/shared.ts";

/**
 * Contract tests for the reusable workflow. They parse the real YAML and run
 * the extracted shell steps with fake package managers: no network, no
 * Actions runner, but the decisions that make an external caller safe are
 * exercised rather than described.
 */

interface Step {
  name?: string;
  id?: string;
  uses?: string;
  if?: string;
  "working-directory"?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
  run?: string;
}

interface Workflow {
  on?: { pull_request?: { types?: string[] } };
  jobs: Record<string, { steps?: Step[] }>;
}

const workflowDir = join(import.meta.dir, "..", ".github", "workflows");
const scratchRoots: string[] = [];
const sourceSha = "0123456789abcdef0123456789abcdef01234567";

function parsed(file: string): Workflow {
  const yaml = (Bun as unknown as { YAML?: { parse(text: string): unknown } }).YAML;
  if (yaml === undefined) throw new Error("Bun.YAML is not available");
  return yaml.parse(readFileSync(join(workflowDir, file), "utf8")) as Workflow;
}

function reviewSteps(): Step[] {
  const steps = parsed("review.yml").jobs.review?.steps;
  if (steps === undefined) throw new Error("review.yml has no jobs.review.steps");
  return steps;
}

function stepNamed(name: string): Step {
  const found = reviewSteps().find((step) => step.name === name);
  if (found === undefined) throw new Error(`review.yml has no step named ${name}`);
  return found;
}

function scriptFor(name: string): string {
  const script = stepNamed(name).run;
  if (script === undefined) throw new Error(`${name} has no run script`);
  return script;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "shadow-workflow-"));
  scratchRoots.push(dir);
  return dir;
}

function write(path: string, content: string, mode?: number): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
  if (mode !== undefined) chmodSync(path, mode);
}

/** A fake executable that records its argv instead of running anything. */
function shim(dir: string, command: string, version = "5.9.3"): void {
  write(
    join(dir, command),
    [
      "#!/bin/bash",
      `if [ "$1" = "--version" ]; then echo "${version}"; exit 0; fi`,
      `echo "${command} $*" >> "$COMMAND_LOG"`,
      "exit 0",
      "",
    ].join("\n"),
    0o755,
  );
}

function runScript(script: string, cwd: string, env: Record<string, string>) {
  const result = spawnSync("/bin/bash", ["-e", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function readLog(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

afterEach(() => {
  for (const dir of scratchRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("workflow contracts", () => {
  test("both workflow files parse as YAML", () => {
    expect(Object.keys(parsed("review.yml").jobs)).toContain("review");
    expect(Object.keys(parsed("ci.yml").jobs)).toContain("check");
  });

  test("shadow source is checked out with the workflow's own repository and sha", () => {
    const text = readFileSync(join(workflowDir, "review.yml"), "utf8");
    expect(text).not.toContain("GITHUB_WORKFLOW_REF");

    const checkout = reviewSteps().find((step) => step.with?.path === ".shadow-src");
    expect(checkout).toBeDefined();
    expect(checkout?.uses).toBe("actions/checkout@v4");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(checkout?.with?.repository).toBe("${{ job.workflow_repository }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
    expect(checkout?.with?.ref).toBe("${{ job.workflow_sha }}");
    expect(checkout?.if).toBe("github.repository != 'Goutam-11/shadow'");
    expect(reviewSteps().some((step) => step.id === "shadowref")).toBe(false);
  });

  test("the reusable workflow does not force test execution", () => {
    for (const step of reviewSteps()) {
      expect(step.env?.SHADOW_TESTS).toBeUndefined();
      expect(step.run ?? "").not.toMatch(/SHADOW_TESTS\s*=/);
    }
  });

  test("the review workflow triggers ready_for_review and exposes the check App id", () => {
    const workflow = parsed("review.yml");
    expect(workflow.on?.pull_request?.types).toContain("ready_for_review");
    const run = stepNamed("Run shadow");
    expect(run.env?.SHADOW_CHECK_APP_ID).toContain("secrets.SHADOW_APP_ID");
  });

  test("the guard rejects unauthorised commenters before the review runner starts", () => {
    const guard = parsed("review.yml").jobs.guard?.steps?.find((step) => step.id === "decide");
    if (guard?.run === undefined) throw new Error("guard step is missing");
    const workspace = scratch();
    const bin = join(workspace, "bin");
    const log = join(workspace, "gh.log");
    mkdirSync(bin, { recursive: true });
    write(
      join(bin, "gh"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${log}"`,
        'echo "Goutam-11/shadow"',
        "",
      ].join("\n"),
      0o755,
    );
    const unauthorisedOutput = join(workspace, "unauthorised.out");
    const unauthorised = runScript(guard.run, workspace, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: unauthorisedOutput,
      EVENT_NAME: "issue_comment",
      REPO: "Goutam-11/shadow",
      ISSUE_NUMBER: "11",
      ISSUE_IS_PR: "true",
      ISSUE_AUTHOR_ASSOCIATION: "CONTRIBUTOR",
    });
    expect(unauthorised.status).toBe(0);
    expect(readFileSync(unauthorisedOutput, "utf8")).toContain("run=false");
    expect(readLog(log)).toBe("");

    const authorOutput = join(workspace, "author.out");
    const authorised = runScript(guard.run, workspace, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      GITHUB_OUTPUT: authorOutput,
      EVENT_NAME: "issue_comment",
      REPO: "Goutam-11/shadow",
      ISSUE_NUMBER: "11",
      ISSUE_IS_PR: "true",
      ISSUE_AUTHOR_ASSOCIATION: "OWNER",
    });
    expect(authorised.status).toBe(0);
    expect(readFileSync(authorOutput, "utf8")).toContain("run=true");
    expect(readLog(log)).toContain("repos/Goutam-11/shadow/pulls/11");
  });

  test("pinned TypeScript is installed and SHADOW_TSC points at it", () => {
    const install = scriptFor("Install pinned review tools");
    expect(install).toContain(`eslint@${TOOL_PINS.eslint}`);
    expect(install).toContain(`@biomejs/biome@${TOOL_PINS.biome}`);
    expect(install).toContain(`typescript@${TOOL_PINS.tsc}`);
    expect(install).toContain("$RUNNER_TEMP/tools/npm");

    const run = stepNamed("Run shadow");
    expect(run.env?.SHADOW_TSC).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal workflow expression
      "${{ runner.temp }}/tools/npm/node_modules/.bin/tsc",
    );
  });

  test("SHADOW_TSC takes precedence over a target's node_modules/.bin/tsc", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const local = join(target, "node_modules", ".bin", "tsc");
    const pinned = join(workspace, "pinned", "tsc");
    write(local, "#!/bin/sh\n", 0o755);
    const previous = process.env.SHADOW_TSC;
    process.env.SHADOW_TSC = pinned;
    try {
      expect(resolve("tsc", target, {})).toBe(pinned);
    } finally {
      if (previous === undefined) delete process.env.SHADOW_TSC;
      else process.env.SHADOW_TSC = previous;
    }
  });

  test("an external caller with no shadow source fails closed and never runs target code", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(join(target, "src"), { recursive: true });
    write(join(target, "src", "action.ts"), "throw new Error('target code must not run');\n");
    mkdirSync(bin);
    shim(bin, "bun");
    const log = join(workspace, "commands.log");

    const result = runScript(scriptFor("Run shadow"), target, {
      GITHUB_WORKSPACE: workspace,
      SHADOW_REPO: "consumer/repo",
      SHADOW_SOURCE_REPO: "Goutam-11/shadow",
      SHADOW_SOURCE_SHA: sourceSha,
      SHADOW_SOURCE_REF: "Goutam-11/shadow/.github/workflows/review.yml@refs/tags/v1",
      COMMAND_LOG: log,
      PATH: bin,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("refusing to run the target repository's code");
    expect(result.stdout).not.toContain("resolved shadow source");
    expect(readLog(log)).toBe("");
  });

  test("an external caller runs the pinned .shadow-src even when target has src/action.ts", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(join(target, "src"), { recursive: true });
    write(join(target, "src", "action.ts"), "throw new Error('target code must not run');\n");
    write(join(workspace, ".shadow-src", "src", "action.ts"), "// pinned shadow\n");
    mkdirSync(bin);
    shim(bin, "bun");
    const log = join(workspace, "commands.log");

    const result = runScript(scriptFor("Run shadow"), target, {
      GITHUB_WORKSPACE: workspace,
      SHADOW_REPO: "consumer/repo",
      SHADOW_SOURCE_REPO: "Goutam-11/shadow",
      SHADOW_SOURCE_SHA: sourceSha,
      SHADOW_SOURCE_REF: "Goutam-11/shadow/.github/workflows/review.yml@refs/tags/v1",
      COMMAND_LOG: log,
      PATH: bin,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`resolved shadow source: Goutam-11/shadow@${sourceSha}`);
    expect(result.stdout).toContain("refs/tags/v1");
    expect(readLog(log)).toBe(`bun ${join(workspace, ".shadow-src", "src", "action.ts")}\n`);
  });

  test("the shadow repo itself may still run its own checkout", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(join(target, "src"), { recursive: true });
    write(join(target, "src", "action.ts"), "// self-hosted shadow\n");
    mkdirSync(bin);
    shim(bin, "bun");
    const log = join(workspace, "commands.log");

    const result = runScript(scriptFor("Run shadow"), target, {
      GITHUB_WORKSPACE: workspace,
      SHADOW_REPO: "Goutam-11/shadow",
      SHADOW_SOURCE_REPO: "",
      SHADOW_SOURCE_SHA: "",
      SHADOW_SOURCE_REF: "",
      COMMAND_LOG: log,
      PATH: bin,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("self-hosted checkout of Goutam-11/shadow");
    expect(readLog(log)).toBe("bun src/action.ts\n");
  });
});

describe("target dependency installation", () => {
  test("the step has no GitHub expression gate and targets the checkout", () => {
    const step = stepNamed("Install the reviewed project's dev dependencies");
    expect(step.if).toBeUndefined();
    expect(step["working-directory"]).toBe("target");
    expect(step.name).toBeDefined();
  });

  test("a target without package.json skips dependency installation", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(target, { recursive: true });
    mkdirSync(bin);
    for (const manager of ["bun", "npm", "pnpm", "yarn"]) shim(bin, manager);
    const log = join(workspace, "commands.log");
    const result = runScript(scriptFor("Install the reviewed project's dev dependencies"), target, {
      COMMAND_LOG: log,
      PATH: bin,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("no package.json at the target root; skipping dependency install");
    expect(readLog(log)).toBe("");
  });

  function installScenario(
    lockfile: string,
    managers: readonly [string, string?][],
  ): { status: number | null; stdout: string; log: string } {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(target, { recursive: true });
    mkdirSync(bin);
    write(join(target, "package.json"), '{"name":"fixture"}\n');
    write(join(target, lockfile), "lock\n");
    for (const [manager, version] of managers) shim(bin, manager, version);
    const log = join(workspace, "commands.log");
    const result = runScript(scriptFor("Install the reviewed project's dev dependencies"), target, {
      COMMAND_LOG: log,
      PATH: bin,
    });
    return { status: result.status, stdout: result.stdout + result.stderr, log: readLog(log) };
  }

  const cases: Array<{ lockfile: string; managers: Array<[string, string?]>; expected: string }> = [
    { lockfile: "bun.lock", managers: [["bun"]], expected: "bun install --frozen-lockfile\n" },
    { lockfile: "bun.lockb", managers: [["bun"]], expected: "bun install --frozen-lockfile\n" },
    {
      lockfile: "package-lock.json",
      managers: [["npm"]],
      expected: "npm ci --no-audit --no-fund\n",
    },
    {
      lockfile: "pnpm-lock.yaml",
      managers: [["pnpm"]],
      expected: "pnpm install --frozen-lockfile\n",
    },
    {
      lockfile: "yarn.lock",
      managers: [["yarn", "1.22.22"]],
      expected: "yarn install --frozen-lockfile\n",
    },
    {
      lockfile: "yarn.lock",
      managers: [["yarn", "4.5.0"]],
      expected: "yarn install --immutable\n",
    },
  ];

  for (const scenario of cases) {
    test(`${scenario.lockfile} installs with the matching manager`, () => {
      const result = installScenario(scenario.lockfile, scenario.managers);
      expect(result.status).toBe(0);
      expect(result.log).toBe(scenario.expected);
    });
  }

  test("pnpm-lock.yaml with no pnpm warns instead of using another manager", () => {
    const result = installScenario("pnpm-lock.yaml", [["bun"], ["npm"]]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::warning::pnpm-lock.yaml is present but pnpm is not on the runner");
    expect(result.log).toBe("");
  });

  test("yarn.lock with no yarn warns instead of using another manager", () => {
    const result = installScenario("yarn.lock", [["bun"], ["npm"]]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("::warning::yarn.lock is present but yarn is not on the runner");
    expect(result.log).toBe("");
  });

  test("package.json without a supported lockfile warns", () => {
    const workspace = scratch();
    const target = join(workspace, "target");
    const bin = join(workspace, "bin");
    mkdirSync(target, { recursive: true });
    mkdirSync(bin);
    write(join(target, "package.json"), '{"name":"fixture"}\n');
    for (const manager of ["bun", "npm", "pnpm", "yarn"]) shim(bin, manager);
    const log = join(workspace, "commands.log");
    const result = runScript(scriptFor("Install the reviewed project's dev dependencies"), target, {
      COMMAND_LOG: log,
      PATH: bin,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      "::warning::package.json has no supported lockfile (bun.lock, bun.lockb, package-lock.json, pnpm-lock.yaml, yarn.lock)",
    );
    expect(readLog(log)).toBe("");
  });
});
