import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { estimatePromptTokens, runEval } from "../../scripts/eval-lib.ts";

test("prompt token accounting reads system + user at chars / 4", () => {
  expect(estimatePromptTokens({ system: "a".repeat(40), user: "b".repeat(40) })).toBe(20);
  expect(estimatePromptTokens({ system: "a".repeat(41), user: "b".repeat(40) })).toBe(21);
});

test(
  "recorded eval carries prompt-level assertions and context token delta",
  async () => {
    const off = await runEval({ mode: "recorded", compare: false });
    const auto = await runEval({ mode: "recorded", compare: false, context: "auto" });

    expect(off.totals.cases).toBeGreaterThanOrEqual(30);
    expect(off.cases.map((testCase) => testCase.id)).toEqual(
      expect.arrayContaining([
        "deletion-01",
        "staged-01",
        "verify-01",
        "feedback-01",
        "tools-01",
        "delta-01",
      ]),
    );
    expect(auto.totals.inputTokens).toBeGreaterThan(off.totals.inputTokens);

    const baseline = JSON.parse(
      readFileSync(join(import.meta.dir, "baseline.json"), "utf8"),
    ) as { totals: { inputTokens: number } };
    expect(off.totals.inputTokens).toBe(baseline.totals.inputTokens);
    expect(off.totals.inputTokens).toBeGreaterThan(off.totals.cases * 1_200);
    for (const id of ["caller-01", "null-01"]) {
      const offCase = off.cases.find((testCase) => testCase.id === id);
      const autoCase = auto.cases.find((testCase) => testCase.id === id);
      expect(autoCase?.inputTokens ?? 0).toBeGreaterThan(offCase?.inputTokens ?? 0);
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
