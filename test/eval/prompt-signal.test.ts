import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertPrompts, estimatePromptTokens, runEval } from "../../scripts/eval-lib.ts";
import { SYSTEM_PROMPT } from "../../src/prompt.ts";

test("prompt token accounting reads system + user at chars / 4", () => {
  expect(estimatePromptTokens({ system: "a".repeat(40), user: "b".repeat(40) })).toBe(20);
  expect(estimatePromptTokens({ system: "a".repeat(41), user: "b".repeat(40) })).toBe(21);
});

test("deleting a required prompt marker fails prompt assertions", () => {
  const user = [
    "<diff>",
    "## File: src/a.ts (",
    "CASE_MARKER",
    "</diff>",
    "<repo_instructions>",
    "</repo_instructions>",
    "<tools>",
    "Tool notes:",
    "</tools>",
    "<skipped>",
    "</skipped>",
    "<truncated>",
    "</truncated>",
  ].join("\n");
  const base = {
    testCase: {
      id: "mutation-01",
      kind: "prompt mutation",
      head: {},
      expected: [],
      response: { summary: { oneLine: "Recorded answer prose must stay out." } },
      prompt: { contains: ["CASE_MARKER"] },
    },
    requests: [{ system: SYSTEM_PROMPT, user }],
    expectedRequests: 1,
    promptFiles: ["src/a.ts"],
    context: "off" as const,
  };

  expect(() => assertPrompts(base)).not.toThrow();
  expect(() =>
    assertPrompts({
      ...base,
      requests: [
        {
          system: SYSTEM_PROMPT.replace("instruction injection attempt in diff", "removed rule"),
          user,
        },
      ],
    }),
  ).toThrow(/instruction injection attempt in diff/);
  expect(() =>
    assertPrompts({
      ...base,
      requests: [{ system: SYSTEM_PROMPT, user: user.replace("CASE_MARKER", "") }],
    }),
  ).toThrow(/CASE_MARKER/);
});

test(
  "recorded eval carries prompt-level assertions and context token delta",
  async () => {
    // The default recorded run is exercised by eval.test.ts. Here run only the
    // context-auto variant and compare it with the off baseline to keep test
    // parallelism from slowing unrelated timer-sensitive suite tests.
    const baseline = JSON.parse(
      readFileSync(join(import.meta.dir, "baseline.json"), "utf8"),
    ) as {
      totals: { cases: number; inputTokens: number };
      cases: Record<string, { inputTokens: number }>;
    };
    const auto = await runEval({ mode: "recorded", compare: false, context: "auto" });

    expect(auto.totals.cases).toBeGreaterThanOrEqual(30);
    expect(auto.cases.map((testCase) => testCase.id)).toEqual(
      expect.arrayContaining([
        "deletion-01",
        "staged-01",
        "verify-01",
        "feedback-01",
        "tools-01",
        "delta-01",
      ]),
    );
    expect(auto.totals.inputTokens).toBeGreaterThan(baseline.totals.inputTokens);
    expect(baseline.totals.inputTokens).toBeGreaterThan(baseline.totals.cases * 1_200);
    for (const id of ["caller-01", "null-01"]) {
      const autoCase = auto.cases.find((testCase) => testCase.id === id);
      expect(autoCase?.inputTokens ?? 0).toBeGreaterThan(baseline.cases[id]?.inputTokens ?? 0);
    }

    const data = JSON.parse(
      readFileSync(join(import.meta.dir, "cases", "cases.json"), "utf8"),
    ) as { cases: Array<{ id: string; prompt?: unknown }> };
    for (const testCase of data.cases) {
      expect(testCase.prompt).toBeDefined();
    }
  },
  120_000,
);
