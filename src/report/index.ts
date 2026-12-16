/**
 * The report is the contract between the pipeline, the CLI, the Action and the
 * skills. `src/report/` is its only serializer (single-writer rule); this file
 * is the public barrel, and the root `src/report.ts` facade re-exports exactly
 * this module so consumers keep their import path.
 */

export type {
  Category,
  Confidence,
  EffortInput,
  Finding,
  MergeRisk,
  MergeRiskInput,
  ReportFormat,
  ReviewReport,
  Severity,
  SkipReason,
  Verdict,
  VerificationRecord,
  VerificationSummary,
  VerifyVerdict,
  WalkthroughDelta,
  WalkthroughExtras,
} from "./types.ts";

export {
  countSeverities,
  effortFor,
  findingId,
  mergeRiskFor,
  sortFindings,
  verdictFor,
} from "./formulas.ts";

export {
  DESCRIBE_MARKER,
  ERROR_MARKER_PREFIX,
  FINDING_MARKER_PREFIX,
  FIXED_MARKER_PREFIX,
  REVIEW_MARKER_PREFIX,
  SHADOW_LOGO_URL,
  brandLine,
  errorMarker,
  findingMarker,
  fixedMarker,
  reviewMarker,
} from "./markers.ts";

export {
  MAX_WALKTHROUGH_CHARS,
  MAX_WALKTHROUGH_FINDINGS,
  WALKTHROUGH_TRUNCATED,
  renderWalkthrough,
} from "./walkthrough.ts";
export { renderInlineComment } from "./inline.ts";
export {
  renderFailureComment,
  renderPartialFailureComment,
  renderResolvedFailureComment,
} from "./failures.ts";
export { renderDescribeBody } from "./describe.ts";
export type { DescribeContent, DescribeOutput } from "./describe.ts";
export { serialiseReport } from "./markdown.ts";
export {
  neutraliseFindingMentions,
  neutraliseMentions,
  neutraliseReportMentions,
} from "./mentions.ts";
