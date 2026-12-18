import { buildContext } from "../context.ts";
import type { FeedbackEntry } from "../config.ts";
import {
  readDiff,
  type DiffFile,
  type TruncatedFile,
} from "../git.ts";
import {
  SYSTEM_PROMPT,
  buildUserPromptPack,
  redactRepoContextSecrets,
  redactSecretLinesWithReport,
  type PromptPack,
} from "../prompt.ts";
import { serialiseReport, sortFindings, type Finding, type VerificationSummary } from "../report.ts";
import { runTools } from "../tools.ts";
import {
  MAX_VERIFY_CANDIDATES,
  applyVerdicts,
  selectVerifyCandidates,
  verifyCandidates,
} from "../verify.ts";
import { buildReport, dedupe, testsRanFor, walkthroughFilesFor } from "./build.ts";
import { dismissedBy, resolveDismissals } from "./feedback.ts";
import { diagramFor } from "./mermaid.ts";
import { filterFindings, parseModelReview } from "./parse.ts";
import { applyPathInstructions } from "./paths.ts";
import type { ToolOutcome } from "../tools.ts";
import type {
  ChangedFileRanges,
  PriorFindingContext,
  ReviewDiagnostics,
  ReviewLocalOptions,
  ReviewLocalResult,
} from "./types.ts";

/**
 * Local review pipeline: git diff -> deterministic tools -> prompt -> model ->
 * validated report. Model output is untrusted: every finding is schema-checked
 * and anchored to a changed hunk before it can exist.
 */

/** The model may report more than the inline noise cap; the rest go in the walkthrough. */
const MODEL_FINDING_CAP = 20;

/**
 * Count-only walkthrough notes for the pattern redaction backstop. Never
 * include a matched value: only how many lines were redacted and how many
 * out-of-range gitleaks findings could not be mapped to content.
 */
function redactionRiskNotes(backstopLines: number, missedFindings: number): string[] {
  const notes: string[] = [];
  if (backstopLines > 0) {
    notes.push(
      `secret redaction backstop: ${backstopLines} line${backstopLines === 1 ? "" : "s"} ` +
        "redacted by deterministic pattern matching (count only; values are never logged)",
    );
  }
  if (missedFindings > 0) {
    notes.push(
      `secret redaction: ${missedFindings} gitleaks finding${missedFindings === 1 ? "" : "s"} ` +
        "target line(s) out of range and could not be content-matched",
    );
  }
  return notes;
}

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

/**
 * The prior inline comments come from shadow's own earlier reviews, but they
 * are still external data. A carried finding keeps its stable id and display
 * fields; the body only states why it is still open. Its anchor is the prior
 * comment's line.
 */
function carriedFinding(prior: PriorFindingContext): Finding {
  const anchor =
    typeof prior.line === "number" && Number.isInteger(prior.line) && prior.line >= 1
      ? prior.line
      : undefined;
  return {
    id: prior.id,
    rule: prior.rule ?? "prior",
    severity: prior.severity,
    category: prior.category ?? "bug",
    path: prior.path,
    // A null/unknown prior anchor is a placeholder for the gate and the risk
    // note; it is not a claim that the finding sits on line 1. Check
    // annotations skip this placeholder.
    line: anchor ?? 1,
    side: "RIGHT",
    title: prior.title,
    body:
      anchor === undefined
        ? "Still open from a previous review: the prior comment's anchor line is no longer available, so the finding was not re-reviewed."
        : "Still open from a previous review: this delta does not change the finding's anchor line, so it was not re-reviewed.",
    evidence:
      anchor === undefined
        ? "carried from a prior review (anchor unavailable)"
        : "carried from a prior review (anchor unchanged)",
    confidence: "high",
    carried: anchor === undefined ? "anchor-unknown" : "anchor-unchanged",
  };
}

/**
 * D13/F2: a delta only proves a prior finding fixed when its anchor was
 * touched. A prior finding whose anchor line is outside the delta's changed
 * ranges (or whose file is not in the delta) is still open: carry it into the
 * report and check gate. A deleted file is a code change, so it is not carried.
 * `.review.yml` feedback can still suppress a carried finding.
 */
function carryOpenFindings(input: {
  priorFindings: readonly PriorFindingContext[] | undefined;
  findings: readonly Finding[];
  files: readonly DiffFile[];
  dismissals: readonly FeedbackEntry[];
}): Finding[] {
  if (input.priorFindings === undefined) return [];
  const currentIds = new Set(input.findings.map((finding) => finding.id));
  const byPath = new Map(input.files.map((file) => [file.path, file]));
  const carried: Finding[] = [];
  for (const prior of input.priorFindings) {
    if (currentIds.has(prior.id)) continue;
    const file = byPath.get(prior.path);
    if (file?.status === "deleted") continue;
    const anchor = prior.line;
    if (
      file !== undefined &&
      typeof anchor === "number" &&
      file.ranges.some((range) => anchor >= range.start && anchor <= range.end)
    ) {
      continue;
    }
    const finding = carriedFinding(prior);
    if (dismissedBy(finding, input.dismissals) !== undefined) continue;
    carried.push(finding);
  }
  return carried;
}

function carriedRiskNotes(findings: readonly Finding[]): string[] {
  return findings.map((finding) => {
    const anchor = finding.carried === "anchor-unknown" ? "anchor unknown" : "anchor unchanged";
    const location =
      finding.carried === "anchor-unknown"
        ? `${finding.path} (anchor unknown)`
        : `${finding.path}:${finding.line}`;
    return (
      `still open from a prior review (${anchor}): ${finding.severity} ` +
      `${location} "${finding.title}"`
    );
  });
}

function withCarriedOneLine(base: string, carried: readonly Finding[]): string {
  if (carried.length === 0) return base;
  const count = carried.length;
  return `${count} prior finding${count === 1 ? "" : "s"} still open on an unchanged anchor. ${base}`;
}

function changedRangesFor(files: readonly DiffFile[]): ChangedFileRanges[] {
  return files.map((file) => ({
    path: file.path,
    status: file.status,
    ranges: file.ranges.map((range) => ({ start: range.start, end: range.end })),
  }));
}

/** Merge a line-boundary prompt truncation into the D15 truncation list. */
function mergePromptTruncation(
  existing: readonly TruncatedFile[],
  promptTruncated: TruncatedFile | undefined,
): TruncatedFile[] {
  if (promptTruncated === undefined) return existing.map((entry) => ({ ...entry }));
  const merged = existing.map((entry) => ({ ...entry }));
  const index = merged.findIndex((entry) => entry.path === promptTruncated.path);
  if (index < 0) {
    merged.push({ ...promptTruncated });
    return merged;
  }
  const current = merged[index];
  if (current !== undefined) {
    merged[index] = {
      path: promptTruncated.path,
      keptLines: Math.min(current.keptLines, promptTruncated.keptLines),
      totalLines: Math.max(current.totalLines, promptTruncated.totalLines),
    };
  }
  return merged;
}

function promptBudgetRisks(
  pack: Pick<PromptPack, "omittedFiles" | "truncatedFile">,
): string[] {
  const parts: string[] = [];
  if (pack.omittedFiles.length > 0) {
    const paths = pack.omittedFiles.map((file) => file.path).join(", ");
    parts.push(
      `${pack.omittedFiles.length} file(s) omitted (prompt_budget) and not reviewed: ${paths}`,
    );
  }
  if (pack.truncatedFile !== undefined) {
    const truncated = pack.truncatedFile;
    parts.push(
      `${truncated.path} truncated at a line boundary (prompt_budget: ${truncated.keptLines} of ${truncated.totalLines} changed lines kept)`,
    );
  }
  return parts.length === 0 ? [] : [`prompt budget: ${parts.join("; ")}`];
}

/** `1.2k` for thousands so the walkthrough note stays one short line. */
function formatThousands(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export async function reviewLocal(options: ReviewLocalOptions): Promise<ReviewLocalResult> {
  const format = options.format ?? "md";
  const policyRisks =
    options.policyNote === undefined || options.policyNote.trim() === ""
      ? []
      : [options.policyNote.trim()];
  const diff = readDiff({
    cwd: options.cwd,
    ...(options.baseRef === undefined ? {} : { baseRef: options.baseRef }),
    ...(options.staged === undefined ? {} : { staged: options.staged }),
    ignore: options.config.review.ignore,
    allowEnv: options.config.review.allowEnv,
  });
  const pathPolicy = applyPathInstructions(
    options.config.review.instructions,
    options.config.review.paths,
    diff.files.map((file) => file.path),
  );
  const pathInstructionRisks = pathPolicy.unmatched.map(
    (glob) => `path instructions for "${glob}" matched no changed files`,
  );

  const tools = runTools({
    cwd: options.cwd,
    files: diff.files,
    config: options.config,
    ...(options.toolPaths === undefined ? {} : { paths: options.toolPaths }),
    ...(options.suppress === undefined ? {} : { suppress: options.suppress }),
  });

  // Redact gitleaks-matched lines and the deterministic pattern backstop
  // before anything consumes the diff text. Use the raw findings so suppressing
  // a finding (`--suppress`, rules off) cannot re-expose the secret value; the
  // findings themselves stay intact.
  const redaction = redactSecretLinesWithReport(diff.files, tools.rawFindings);
  diff.files = redaction.files;

  const suppressed = new Set(options.suppress ?? []);
  const toolFindings = filterFindings(tools.findings, options.config, suppressed);
  const attempted = attemptedTools(tools.outcomes);
  const testsRan = testsRanFor(tools.outcomes);
  // `.review.yml` feedback is read-only state: config plus git, never a marker.
  const dismissals = resolveDismissals(options.config.feedback, options.cwd);

  if (diff.files.length === 0) {
    const carried =
      options.deltaReview === true
        ? carryOpenFindings({
            priorFindings: options.priorFindings,
            findings: [],
            files: diff.files,
            dismissals: dismissals.active,
          })
        : [];
    const findings = sortFindings(carried);
    const baseLine = diff.skipped.length > 0 ? "Nothing reviewable." : "No changes to review.";
    const report = buildReport({
      files: diff.files,
      skipped: diff.skipped,
      truncated: diff.truncated,
      findings,
      target: diff,
      model: null,
      oneLine: withCarriedOneLine(baseLine, carried),
      walkthroughFiles: [],
      diagram: diagramFor([], findings, diff.skipped.length),
      risks: [
        ...policyRisks,
        ...pathInstructionRisks,
        ...tools.notes,
        ...redactionRiskNotes(redaction.backstopLines, redaction.missedFindings),
        ...carriedRiskNotes(carried),
      ],
      testsRan,
      ...(options.target === undefined ? {} : { pr: options.target }),
    });
    const diagnostics: ReviewDiagnostics = {
      outcomes: tools.outcomes,
      attempted,
      allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
      suggestionsDropped: 0,
      changedPaths: diff.files.map((file) => file.path),
      changedRanges: changedRangesFor(diff.files),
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
  let context =
    options.config.review.context === "auto"
      ? buildContext({ cwd: options.cwd, files: diff.files, config: options.config })
      : undefined;
  let contextBackstopLines = 0;
  if (context !== undefined) {
    const redactedContext = redactRepoContextSecrets(context);
    context = redactedContext.context;
    contextBackstopLines = redactedContext.backstopLines;
  }
  const contextStats =
    context === undefined
      ? undefined
      : {
          files: context.excerpts.length,
          lines: context.lines,
          estimatedTokens: context.estimatedTokens,
          latencyMs: context.latencyMs,
        };

  // The model may report at most MODEL_FINDING_CAP findings; budget.maxInlineComments
  // only caps inline publishing (clamped to MAX_INLINE_COMMENTS in publishReview).
  const findingCap = MODEL_FINDING_CAP;
  const promptPack = buildUserPromptPack({
    files: diff.files,
    skipped: diff.skipped,
    truncated: diff.truncated,
    toolFindings,
    toolNotes: tools.notes,
    ...(tools.tests === undefined ? {} : { tests: tools.tests }),
    instructions: pathPolicy.instructions,
    maxFindings: findingCap,
    dismissals: dismissals.active,
    ...(options.priorFindings === undefined ? {} : { priorFindings: options.priorFindings }),
    ...(options.prIntent === undefined ? {} : { prIntent: options.prIntent }),
    ...(options.priorWalkthrough === undefined
      ? {}
      : { priorWalkthrough: options.priorWalkthrough }),
    ...(context === undefined ? {} : { context }),
  });
  const omittedPaths = new Set(promptPack.omittedFiles.map((file) => file.path));
  const reviewedFiles = diff.files.filter((file) => !omittedPaths.has(file.path));
  const truncatedFiles = mergePromptTruncation(diff.truncated, promptPack.truncatedFile);
  const promptRisks = promptBudgetRisks(promptPack);

  const response = await options.modelClient.complete({
    system: SYSTEM_PROMPT,
    user: promptPack.prompt,
  });
  const parsed = parseModelReview(response.content, reviewedFiles, findingCap);
  let modelFindings = filterFindings(parsed.findings, options.config, suppressed);

  // P2 (#22): one bounded refutation pass over the candidate findings. Tool
  // findings are deterministic evidence and are never re-judged. A model or
  // guard failure propagates: verification is never silently skipped.
  let verification: VerificationSummary | undefined;
  let verificationRequests = 0;
  let verificationInputTokens = 0;
  let verificationOutputTokens = 0;
  if (options.config.review.verify === "candidates") {
    const candidates = selectVerifyCandidates(modelFindings);
    if (candidates.length > 0) {
      const outcome = await verifyCandidates({
        candidates,
        files: reviewedFiles,
        toolFindings,
        ...(context === undefined ? {} : { context }),
        ...(options.prIntent === undefined ? {} : { prIntent: options.prIntent }),
        modelClient: options.modelClient,
      });
      const applied = applyVerdicts(modelFindings, outcome.verdicts);
      modelFindings = applied.findings;
      verification = {
        candidates: candidates.length,
        confirmed: outcome.verdicts.filter((verdict) => verdict.verdict === "confirmed").length,
        rejected: outcome.verdicts.filter((verdict) => verdict.verdict === "rejected").length,
        uncertain: outcome.verdicts.filter((verdict) => verdict.verdict === "uncertain").length,
        requests: outcome.requests,
        verdicts: outcome.verdicts,
        dropped: applied.removed.map((finding) => ({
          id: finding.id,
          path: finding.path,
          line: finding.line,
          severity: finding.severity,
          title: finding.title,
          verdict: "rejected",
          reason:
            outcome.verdicts.find((verdict) => verdict.id === finding.id)?.reason ??
            "no reason given",
        })),
      };
      verificationRequests = outcome.requests;
      verificationInputTokens = outcome.usage.inputTokens;
      verificationOutputTokens = outcome.usage.outputTokens;
    }
  }

  const risks = [
    ...policyRisks,
    ...pathInstructionRisks,
    ...promptRisks,
    ...parsed.walkthrough.risks,
    ...tools.notes,
    ...redactionRiskNotes(
      redaction.backstopLines + contextBackstopLines,
      redaction.missedFindings,
    ),
  ];
  if (verification !== undefined) {
    risks.push(
      `verifier: ${verification.candidates} candidate(s) checked — ${verification.confirmed} confirmed, ` +
        `${verification.rejected} rejected, ${verification.uncertain} uncertain; rejected findings were ` +
        `dropped and uncertain ones had confidence lowered (D5: the pass spent ${verification.requests} request(s))`,
    );
    // A rejected blocker flips the check to success by design (P2); name it and
    // its reason in the walkthrough so a human can audit the gate change. The
    // list is bounded by the candidate cap.
    for (const dropped of verification.dropped.slice(0, MAX_VERIFY_CANDIDATES)) {
      risks.push(
        `verifier rejected ${dropped.severity} ${dropped.path}:${dropped.line} ` +
          `"${dropped.title.replace(/\s+/g, " ")}": ${dropped.reason.replace(/\s+/g, " ")}`,
      );
    }
  }

  const allFindings = dedupe(sortFindings([...toolFindings, ...modelFindings]));

  // Deterministic enforcement: the model alone is not trusted to respect the
  // dismissal list, so matching findings are dropped after validation.
  let findings: Finding[] = [];
  let suppressedFindings = 0;
  for (const finding of allFindings) {
    if (dismissedBy(finding, dismissals.active) === undefined) findings.push(finding);
    else suppressedFindings += 1;
  }

  const carried =
    options.deltaReview === true
      ? carryOpenFindings({
          priorFindings: options.priorFindings,
          findings,
          files: diff.files,
          dismissals: dismissals.active,
        })
      : [];
  if (carried.length > 0) {
    findings = sortFindings([...findings, ...carried]);
    risks.push(...carriedRiskNotes(carried));
  }

  if (suppressedFindings > 0) {
    risks.push(`${suppressedFindings} finding(s) suppressed by .review.yml feedback`);
  }
  if (dismissals.reopened.length > 0) {
    const count = dismissals.reopened.length;
    risks.push(
      `${count} feedback ${count === 1 ? "entry" : "entries"} re-opened by a code change since the recorded sha`,
    );
  }
  if (dismissals.unresolved.length > 0) {
    const count = dismissals.unresolved.length;
    risks.push(
      `${count} feedback ${count === 1 ? "entry" : "entries"} ignored: the recorded sha is not in this clone`,
    );
  }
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
    truncated: truncatedFiles,
    promptOmittedFiles: promptPack.omittedFiles,
    findings,
    target: diff,
    model: {
      id: response.model,
      provider: "opencode-go",
      inputTokens: response.usage.inputTokens + verificationInputTokens,
      outputTokens: response.usage.outputTokens + verificationOutputTokens,
      // D5 accounting: retries and the verifier pass are real requests.
      requests: response.attempts + verificationRequests,
    },
    oneLine: withCarriedOneLine(
      parsed.oneLine.trim() !== ""
        ? parsed.oneLine
        : findings[0]?.title ?? "No findings from the review.",
      carried,
    ),
    walkthroughFiles:
      parsed.walkthrough.files.length > 0
        ? parsed.walkthrough.files
        : walkthroughFilesFor(reviewedFiles),
    diagram:
      parsed.walkthrough.diagram !== ""
        ? parsed.walkthrough.diagram
        : diagramFor(reviewedFiles, findings, diff.skipped.length + promptPack.omittedFiles.length),
    risks,
    assessment: parsed.walkthrough.assessment,
    testsRan,
    ...(contextStats === undefined ? {} : { context: contextStats }),
    ...(verification === undefined ? {} : { verification }),
    ...(options.target === undefined ? {} : { pr: options.target }),
  });

  const diagnostics: ReviewDiagnostics = {
    outcomes: tools.outcomes,
    attempted,
    allAttemptedFailed: attempted.length > 0 && attempted.every((outcome) => outcome.status === "failed"),
    suggestionsDropped: parsed.suggestionsDropped,
    changedPaths: diff.files.map((file) => file.path),
    changedRanges: changedRangesFor(diff.files),
  };

  return { code: 0, out: serialiseReport(report, format), report, diagnostics };
}
