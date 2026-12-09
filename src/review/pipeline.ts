import { buildContext } from "../context.ts";
import { readDiff } from "../git.ts";
import { SYSTEM_PROMPT, buildUserPrompt } from "../prompt.ts";
import { serialiseReport, sortFindings } from "../report.ts";
import { runTools } from "../tools.ts";
import { buildReport, dedupe, testsRanFor, walkthroughFilesFor } from "./build.ts";
import { diagramFor } from "./mermaid.ts";
import { filterFindings, parseModelReview } from "./parse.ts";
import type { ToolOutcome } from "../tools.ts";
import type { ReviewDiagnostics, ReviewLocalOptions, ReviewLocalResult } from "./types.ts";

/**
 * Local review pipeline: git diff -> deterministic tools -> prompt -> model ->
 * validated report. Model output is untrusted: every finding is schema-checked
 * and anchored to a changed hunk before it can exist.
 */

/** The model may report more than the inline noise cap; the rest go in the walkthrough. */
const MODEL_FINDING_CAP = 20;

/**
 * Tools that actually ran, for the check gate. Test execution is evidence, not
 * a lint pass: a failing or crashed test command must not trip
 * `allAttemptedFailed` (D10); the walkthrough notes it instead.
 */
export function attemptedTools(outcomes: readonly ToolOutcome[]): ToolOutcome[] {
  return outcomes.filter(
    (outcome) => outcome.name !== "tests" && outcome.status !== "skipped",
  );
}

/** `1.2k` for thousands so the walkthrough note stays one short line. */
function formatThousands(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export async function reviewLocal(options: ReviewLocalOptions): Promise<ReviewLocalResult> {
  const format = options.format ?? "md";
  const diff = readDiff({
    cwd: options.cwd,
    ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
    ...(options.staged === undefined ? {} : { staged: options.staged }),
    ignore: options.config.review.ignore,
  });

  const tools = runTools({
    cwd: options.cwd,
    files: diff.files,
    config: options.config,
    ...(options.toolPaths === undefined ? {} : { paths: options.toolPaths }),
  });

  const suppressed = new Set(options.suppress ?? []);
  const toolFindings = filterFindings(tools.findings, options.config, suppressed);
  const attempted = attemptedTools(tools.outcomes);
  const testsRan = testsRanFor(tools.outcomes);

  if (diff.files.length === 0) {
    const report = buildReport({
      files: diff.files,
      skipped: diff.skipped,
      truncated: diff.truncated,
      findings: [],
      target: diff,
      model: null,
      oneLine: diff.skipped.length > 0 ? "Nothing reviewable." : "No changes to review.",
      walkthroughFiles: [],
      diagram: diagramFor([], [], diff.skipped.length),
      risks: tools.notes,
      testsRan,
      ...(options.target === undefined ? {} : { pr: options.target }),
    });
    const diagnostics: ReviewDiagnostics = {
      outcomes: tools.outcomes,
      attempted,
      allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
      suggestionsDropped: 0,
      changedPaths: diff.files.map((file) => file.path),
    };
    if (format === "md") {
      const message =
        diff.skipped.length > 0
          ? `nothing reviewable: ${diff.skipped.length} files skipped (${diff.skipped
              .map((file) => file.path)
              .join(", ")})`
          : "nothing to review: working tree matches origin/main";
      return { code: 0, out: message, report, diagnostics };
    }
    return { code: 0, out: serialiseReport(report, format), report, diagnostics };
  }

  // Repo context is built after the tools and before the prompt (P1). Off by
  // default: it is opt-in until the eval shows a gain (issue #21).
  const context =
    options.config.review.context === "auto"
      ? buildContext({ cwd: options.cwd, files: diff.files, config: options.config })
      : undefined;
  const contextStats =
    context === undefined
      ? undefined
      : {
          files: context.excerpts.length,
          lines: context.lines,
          estimatedTokens: context.estimatedTokens,
          latencyMs: context.latencyMs,
        };

  // `maxInlineComments` caps inline posting, not what the model may report: the
  // remainder belongs in the walkthrough (PLAN §6 noise cap).
  const findingCap = Math.max(MODEL_FINDING_CAP, options.config.budget.maxInlineComments);
  const prompt = buildUserPrompt({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    toolFindings,
    toolNotes: tools.notes,
    ...(tools.tests === undefined ? {} : { tests: tools.tests }),
    instructions: options.config.review.instructions,
    maxFindings: findingCap,
    ...(options.priorFindings === undefined ? {} : { priorFindings: options.priorFindings }),
    ...(options.prIntent === undefined ? {} : { prIntent: options.prIntent }),
    ...(options.priorWalkthrough === undefined
      ? {}
      : { priorWalkthrough: options.priorWalkthrough }),
    ...(context === undefined ? {} : { context }),
  });

  const response = await options.modelClient.complete({ system: SYSTEM_PROMPT, user: prompt });
  const parsed = parseModelReview(response.content, diff.files, findingCap);
  const modelFindings = filterFindings(parsed.findings, options.config, suppressed);
  const findings = dedupe(sortFindings([...toolFindings, ...modelFindings]));

  const risks = [...parsed.walkthrough.risks, ...tools.notes];
  if (parsed.walkthroughMissing) {
    risks.push("the model omitted the walkthrough; files and diagram were generated from the diff");
  }
  if (parsed.dropped > 0) {
    risks.push(
      `${parsed.dropped} model finding(s) dropped: invalid fields or outside the changed hunks.`,
    );
  }
  if (parsed.suggestionsDropped > 0) {
    risks.push(
      `${parsed.suggestionsDropped} suggestion(s) dropped: the anchor did not match the new file, the replacement exceeded 12 lines, or indentation could not be restored. The finding is kept as prose.`,
    );
  }
  if (attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed")) {
    risks.push(
      `every enabled tool crashed (${attempted.map((outcome) => outcome.name).join(", ")}); nothing was machine-validated`,
    );
  }
  if (context !== undefined) {
    if (context.error !== undefined) {
      risks.push(`repo context: retrieval failed (${context.error}); the review ran without it`);
    } else {
      const budgetNote =
        context.dropped.length > 0
          ? `; ${context.dropped.length} candidate(s) skipped for the token budget`
          : "";
      risks.push(
        `repo context: ${context.excerpts.length} file(s), ${context.lines} line(s), ` +
          `~${formatThousands(context.estimatedTokens)} tokens, ${context.greps} grep call(s), ` +
          `${context.latencyMs} ms${budgetNote}`,
      );
    }
  }

  const report = buildReport({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    findings,
    target: diff,
    model: {
      id: response.model,
      provider: "opencode-go",
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
    },
    oneLine:
      parsed.oneLine.trim() !== ""
        ? parsed.oneLine
        : findings[0]?.title ?? "No findings from the review.",
    walkthroughFiles:
      parsed.walkthrough.files.length > 0
        ? parsed.walkthrough.files
        : walkthroughFilesFor(diff.files),
    diagram:
      parsed.walkthrough.diagram !== ""
        ? parsed.walkthrough.diagram
        : diagramFor(diff.files, findings, diff.skipped.length),
    risks,
    assessment: parsed.walkthrough.assessment,
    testsRan,
    ...(contextStats === undefined ? {} : { context: contextStats }),
    ...(options.target === undefined ? {} : { pr: options.target }),
  });

  const diagnostics: ReviewDiagnostics = {
    outcomes: tools.outcomes,
    attempted,
    allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
    suggestionsDropped: parsed.suggestionsDropped,
    changedPaths: diff.files.map((file) => file.path),
  };

  return { code: 0, out: serialiseReport(report, format), report, diagnostics };
}
