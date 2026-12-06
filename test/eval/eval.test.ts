import { expect, test } from "bun:test";
import { runEval } from "../../scripts/eval-lib.ts";

test(
  "recorded eval matches the baseline",
  async () => {
    const result = await runEval({ mode: "recorded" });
    expect(result.cases.length).toBeGreaterThanOrEqual(24);
    expect(result.totals.expected).toBeGreaterThan(0);
    expect(result.totals.recall).toBeGreaterThan(0.9);
    expect(result.regressions).toEqual([]);
    expect(result.durationMs).toBeLessThan(120_000);
  },
  120_000,
);
