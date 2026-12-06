import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TestSetting } from "../config.ts";
import type { ToolContext } from "./context.ts";
import { execute, firstLine } from "./shared.ts";
import type { ExecResult, TestEvidence, TestStatus } from "./types.ts";

/**
 * Test-execution evidence (P3). Tests are repository code, so this runner is
 * the one tool that executes the reviewed tree. It is opt-in (`tools.tests:
 * auto`, or `SHADOW_TESTS=auto` from the review workflow), bounded to five
 * minutes, and every failure mode is a note: a test failure is evidence, a
 * crash is a note, and neither fails the review by itself.
 */

export const TEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_CHARS = 3_000;

/**
 * Credentials and workflow control files are removed from the test child's
 * environment. Test code must not see the review token or edit later steps
 * through GITHUB_ENV/GITHUB_PATH.
 */
const STRIPPED_ENV = new Set([
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "OPENCODE_API_KEY",
  "SHADOW_APP_PRIVATE_KEY",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "GITHUB_ENV",
  "GITHUB_OUTPUT",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
]);

interface DetectedCommand {
  command: string;
  args: string[];
  display: string;
}

type Detection = { ok: true; detected: DetectedCommand } | { ok: false; detail: string };

/** `auto` runs only when a manifest and the matching runner both exist. */
export function runTests(ctx: ToolContext): TestEvidence | undefined {
  const env = ctx.env ?? process.env;
  if (testSetting(env, ctx.config.tools.tests) === "off") {
    ctx.skip("tests", "disabled by tools.tests");
    return undefined;
  }
  if (ctx.files.length === 0) {
    ctx.skip("tests", "no reviewable files");
    return undefined;
  }

  const explicit = ctx.config.tools.testCommand?.trim() ?? "";
  const detection =
    explicit === ""
      ? detectCommand(ctx.cwd)
      : { ok: true as const, detected: { command: explicit, args: [], display: explicit } };
  if (!detection.ok) {
    ctx.skip("tests", detection.detail);
    return undefined;
  }

  const started = Date.now();
  const result =
    explicit === ""
      ? execute(
          detection.detected.command,
          detection.detected.args,
          ctx.cwd,
          TEST_TIMEOUT_MS,
          testEnv(env),
        )
      : execute(explicit, [], ctx.cwd, TEST_TIMEOUT_MS, testEnv(env), true);
  const durationMs = Date.now() - started;

  if (result.error?.code === "ENOENT") {
    ctx.skip("tests", `${detection.detected.command} not installed`);
    return undefined;
  }
  if (!result.timedOut && result.status === 127 && explicit !== "") {
    ctx.skip("tests", `test command not found: ${firstLine(result.stderr || result.stdout)}`);
    return undefined;
  }
  // Bun exits 1 when it finds no test files; pytest exits 5. Neither is a
  // failed test run, so report the absence instead of inventing a failure.
  if (!result.timedOut && isNoTests(result)) {
    ctx.skip("tests", "no test files collected");
    return undefined;
  }

  const output = tail(`${result.stdout}\n${result.stderr}`);
  const counts = countTests(output);
  const status = testStatus(result);
  const summary =
    status === "crashed"
      ? result.timedOut
        ? `timed out after ${Math.round(TEST_TIMEOUT_MS / 1000)}s`
        : "crashed before reporting a result"
      : formatSummary(status, counts, result);

  const evidence: TestEvidence = {
    command: detection.detected.display,
    status,
    passed: counts.passed,
    failed: counts.failed,
    durationMs,
    summary,
    output,
  };

  if (status === "passed") {
    ctx.record({ name: "tests", status: "ok", detail: summary, findings: 0 });
  } else {
    // A test failure or crash is evidence in the walkthrough, not a gate.
    ctx.record({ name: "tests", status: "failed", detail: summary, findings: 0 });
  }
  return evidence;
}

export function testSetting(env: NodeJS.ProcessEnv, configured: TestSetting): TestSetting {
  const override = env.SHADOW_TESTS;
  if (override === "off") return "off";
  if (override === "auto" || override === "on") return "auto";
  return configured;
}

export function testEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (STRIPPED_ENV.has(key) || value === undefined) continue;
    env[key] = value;
  }
  return env;
}

function detectCommand(cwd: string): Detection {
  if (existsSync(join(cwd, "package.json"))) {
    if (Bun.which("bun") === null) {
      return { ok: false, detail: "bun not installed (tools.testCommand unset)" };
    }
    return { ok: true, detected: { command: "bun", args: ["test"], display: "bun test" } };
  }
  const pythonManifest = ["pyproject.toml", "pytest.ini", "setup.cfg"].some((file) =>
    existsSync(join(cwd, file)),
  );
  if (!pythonManifest) return { ok: false, detail: "no test manifest" };
  if (Bun.which("pytest") === null) {
    return { ok: false, detail: "pytest not installed (tools.testCommand unset)" };
  }
  return { ok: true, detected: { command: "pytest", args: ["-q"], display: "pytest -q" } };
}

function testStatus(result: ExecResult): TestStatus {
  if (result.timedOut) return "crashed";
  if (result.status === null) return "crashed";
  return result.status === 0 ? "passed" : "failed";
}

function isNoTests(result: ExecResult): boolean {
  const output = `${result.stdout}\n${result.stderr}`;
  return /Tests need .*\.test|No tests found|no tests ran/i.test(output);
}

export function countTests(output: string): { passed: number; failed: number } {
  const bunPass = /^\s*(\d+)\s+pass\s*$/m.exec(output);
  const bunFail = /^\s*(\d+)\s+fail\s*$/m.exec(output);
  if (bunPass !== null || bunFail !== null) {
    return { passed: Number(bunPass?.[1] ?? 0), failed: Number(bunFail?.[1] ?? 0) };
  }
  const passed = /(\d+)\s+passed\b/i.exec(output);
  const failed = /(\d+)\s+failed\b/i.exec(output);
  const errors = /(\d+)\s+errors?\b/i.exec(output);
  return {
    passed: Number(passed?.[1] ?? 0),
    failed: Number(failed?.[1] ?? 0) + Number(errors?.[1] ?? 0),
  };
}

function formatSummary(
  status: TestStatus,
  counts: { passed: number; failed: number },
  result: ExecResult,
): string {
  const parts: string[] = [];
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.passed > 0) parts.push(`${counts.passed} passed`);
  if (parts.length === 0) {
    return status === "passed" ? "passed (no test counts parsed)" : `exit ${result.status ?? "signal"}`;
  }
  return parts.join(", ");
}

function tail(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_OUTPUT_CHARS) return trimmed;
  return `… [output truncated]\n${trimmed.slice(-MAX_OUTPUT_CHARS)}`;
}
