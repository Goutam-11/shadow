import { expect, test } from "bun:test";
import { compareToBaseline, type EvalCaseResult, type EvalTotals } from "../../scripts/eval-lib.ts";

function totals(overrides: Partial<EvalTotals> = {}): EvalTotals {
  return {
    cases: 1,
    expected: 1,
    matched: 1,
    findings: 1,
    falsePositives: 0,
    dropped: 0,
    inline: 1,
    claims: 1,
    anchored: 1,
    inputTokens: 1_200,
    recall: 1,
    precision: 1,
    anchorPrecision: 1,
    ...overrides,
  };
}

function caseResult(overrides: Partial<EvalCaseResult> = {}): EvalCaseResult {
  return {
    id: "case-1",
    kind: "regression",
    expected: 1,
    matched: 1,
    findings: 1,
    falsePositives: 0,
    dropped: 0,
    inline: 1,
    claims: 1,
    anchored: 1,
    inputTokens: 1_200,
    ok: true,
    ...overrides,
  };
}

test("a dropped matched finding is a regression", () => {
  const current = caseResult({ matched: 0, findings: 0 });
  const baseline = { cases: { "case-1": caseResult() }, totals: totals() };
  const regressions = compareToBaseline([current], totals({ matched: 0, findings: 0, recall: 0 }), baseline);
  expect(regressions.some((entry) => entry.includes("matched 0 < baseline 1"))).toBe(true);
});

test("a new false positive is a regression", () => {
  const current = caseResult({ falsePositives: 1, findings: 2 });
  const baseline = { cases: { "case-1": caseResult() }, totals: totals() };
  const regressions = compareToBaseline([current], totals({ falsePositives: 1, findings: 2 }), baseline);
  expect(regressions.some((entry) => entry.includes("false positives 1 > baseline 0"))).toBe(true);
});

test("an identical run has no regressions", () => {
  const current = caseResult();
  const baseline = { cases: { "case-1": caseResult() }, totals: totals() };
  expect(compareToBaseline([current], totals(), baseline)).toEqual([]);
});

test("a missing baseline is a regression", () => {
  const regressions = compareToBaseline([caseResult()], totals(), undefined);
  expect(regressions[0]).toContain("baseline missing");
});
