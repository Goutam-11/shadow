import { runEval, writeBaseline } from "./eval-lib.ts";

const args = process.argv.slice(2);
const allowed = new Set(["--update", "--live"]);
for (const arg of args) {
  if (!allowed.has(arg)) {
    console.error(`unknown option: ${arg}`);
    console.error("usage: bun run eval [--update] [--live]");
    process.exit(2);
  }
}

const update = args.includes("--update");
const live = args.includes("--live") || process.env.SHADOW_LIVE === "1";
if (update && live) {
  console.error("--update is recorded-mode only; a live baseline is not deterministic");
  process.exit(2);
}

const apiKey = process.env.OPENCODE_API_KEY;
const result = await runEval({
  mode: live ? "live" : "recorded",
  compare: !update,
  ...(apiKey === undefined ? {} : { apiKey }),
});

const widths = [30, 24, 4, 4, 4, 5, 7];
const pad = (value: string, index: number): string =>
  value.padEnd(widths[index] ?? 8);
const header = ["case", "kind", "exp", "tp", "fp", "drop", "inline"];
console.log(header.map(pad).join(" "));
console.log("-".repeat(header.reduce((total, _, index) => total + (widths[index] ?? 8) + 1, 0)));
for (const testCase of result.cases) {
  console.log(
    [
      testCase.id,
      testCase.kind,
      String(testCase.expected),
      String(testCase.matched),
      String(testCase.falsePositives),
      String(testCase.dropped),
      String(testCase.inline),
    ]
      .map(pad)
      .join(" "),
  );
}
console.log("-".repeat(header.reduce((total, _, index) => total + (widths[index] ?? 8) + 1, 0)));
const totals = result.totals;
console.log(
  `TOTAL ${totals.cases} cases · expected ${totals.expected} · matched ${totals.matched} · ` +
    `FP ${totals.falsePositives} · dropped ${totals.dropped} · inline ${totals.inline}`,
);
console.log(
  `recall ${(totals.recall * 100).toFixed(1)}% · precision ${(totals.precision * 100).toFixed(1)}% · ` +
    `anchor ${(totals.anchorPrecision * 100).toFixed(1)}% · ${result.durationMs} ms`,
);

if (update) {
  writeBaseline(result);
  console.log("baseline written to test/eval/baseline.json");
} else if (result.regressions.length > 0) {
  console.error("\nregressions against test/eval/baseline.json:");
  for (const regression of result.regressions) console.error(`  - ${regression}`);
  process.exit(1);
}
