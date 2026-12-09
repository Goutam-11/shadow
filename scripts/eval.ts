import { runEval, writeBaseline } from "./eval-lib.ts";

const args = process.argv.slice(2);
const valueFlags = new Set(["--context"]);
const flagArgs: string[] = [];
const values = new Map<string, string>();
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index] ?? "";
  const equals = arg.indexOf("=");
  if (arg.startsWith("--") && equals > 0) {
    const name = arg.slice(0, equals);
    if (!valueFlags.has(name)) {
      console.error(`unknown option: ${arg}`);
      console.error("usage: bun run eval [--update] [--live] [--context off|auto]");
      process.exit(2);
    }
    values.set(name, arg.slice(equals + 1));
    continue;
  }
  if (valueFlags.has(arg)) {
    const value = args[index + 1];
    if (value === undefined) {
      console.error(`${arg} needs a value (off or auto)`);
      process.exit(2);
    }
    values.set(arg, value);
    index += 1;
    continue;
  }
  flagArgs.push(arg);
}

const allowed = new Set(["--update", "--live"]);
for (const arg of flagArgs) {
  if (!allowed.has(arg)) {
    console.error(`unknown option: ${arg}`);
    console.error("usage: bun run eval [--update] [--live] [--context off|auto]");
    process.exit(2);
  }
}

const context = values.get("--context") ?? process.env.SHADOW_EVAL_CONTEXT;
if (context !== undefined && context !== "off" && context !== "auto") {
  console.error(`--context must be off or auto (got ${context})`);
  process.exit(2);
}

const update = flagArgs.includes("--update");
const live = flagArgs.includes("--live") || process.env.SHADOW_LIVE === "1";
if (update && live) {
  console.error("--update is recorded-mode only; a live baseline is not deterministic");
  process.exit(2);
}

const apiKey = process.env.OPENCODE_API_KEY;
const result = await runEval({
  mode: live ? "live" : "recorded",
  compare: !update,
  ...(context === undefined ? {} : { context }),
  ...(apiKey === undefined ? {} : { apiKey }),
});
console.log(
  `mode ${live ? "live" : "recorded"} · context ${context ?? "off"} (` +
    `${context === "auto" ? "repo context on" : "repo context off"})`,
);

const widths = [30, 24, 4, 4, 4, 5, 7, 7];
const pad = (value: string, index: number): string =>
  value.padEnd(widths[index] ?? 8);
const header = ["case", "kind", "exp", "tp", "fp", "drop", "inline", "in"];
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
      String(testCase.inputTokens),
    ]
      .map(pad)
      .join(" "),
  );
}
console.log("-".repeat(header.reduce((total, _, index) => total + (widths[index] ?? 8) + 1, 0)));
const totals = result.totals;
console.log(
  `TOTAL ${totals.cases} cases · expected ${totals.expected} · matched ${totals.matched} · ` +
    `FP ${totals.falsePositives} · dropped ${totals.dropped} · inline ${totals.inline} · ` +
    `in ${totals.inputTokens}`,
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
