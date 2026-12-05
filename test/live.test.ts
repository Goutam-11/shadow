import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/cli.ts";
import { createOpenCodeClient } from "../src/model.ts";
import type { ReviewReport } from "../src/report.ts";
import { createSeededBugRepo } from "./fixtures/seeded-bug/setup.ts";

/**
 * Opt-in live-model check (docs/PLAN.md §9 phase 2). CI and local runs skip it
 * unless SHADOW_LIVE=1 and OPENCODE_API_KEY are set; recorded responses cover
 * the deterministic path.
 */

const apiKey = process.env.OPENCODE_API_KEY ?? "";
const live = process.env.SHADOW_LIVE === "1" && apiKey !== "";
const liveTest = live ? test : test.skip;

function findRuff(): string | undefined {
  const fromPath = Bun.which("ruff");
  if (fromPath) return fromPath;
  const local = join(import.meta.dir, "..", ".shadow", "home", ".local", "bin", "ruff");
  return existsSync(local) ? local : undefined;
}

liveTest("live model reproduces the seeded blocker", async () => {
  if (!live) return;
  const fixture = createSeededBugRepo();
  try {
    const home = join(fixture.root, "home");
    mkdirSync(home, { recursive: true });
    const ruff = findRuff();
    const result = await run(["review", "--format", "json"], {
      cwd: fixture.root,
      home,
      ...(ruff === undefined ? {} : { toolPaths: { ruff } }),
      modelClient: createOpenCodeClient({ apiKey, model: "deepseek-v4.1-flash" }),
    });

    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as ReviewReport;
    expect(report.summary.verdict).toBe("request_changes");
    expect(report.findings.some((finding) => finding.path === "src/install.ts" && finding.line === 42)).toBe(true);
  } finally {
    fixture.cleanup();
  }
}, 120_000);
