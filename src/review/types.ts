import type { ShadowConfig } from "../config.ts";
import type { ChangedRange, FileStatus } from "../git.ts";
import type { ModelClient } from "../model.ts";
import type { PriorFindingSummary } from "../prompt.ts";
import type { Category, Finding, ReportFormat, ReviewReport } from "../report.ts";
import type { ToolOutcome, ToolPaths } from "../tools.ts";

/** The prior inline comment's anchor and category, when the marker carries them. */
export interface PriorFindingContext extends PriorFindingSummary {
  /** Anchor line of the prior inline comment; null when GitHub no longer maps it. */
  line?: number | null;
  category?: Category;
}

/** One file in the current diff and its right-side changed ranges. */
export interface ChangedFileRanges {
  path: string;
  status: FileStatus;
  ranges: readonly ChangedRange[];
}

export interface ReviewTarget {
  mode: "pr";
  owner: string;
  repo: string;
  number: number;
}

export interface ReviewLocalOptions {
  cwd: string;
  config: ShadowConfig;
  modelClient: ModelClient;
  baseRef?: string;
  staged?: boolean;
  format?: ReportFormat;
  suppress?: readonly string[];
  toolPaths?: ToolPaths;
  /** Present when the run is a GitHub PR review; the local CLI leaves it unset. */
  target?: ReviewTarget;
  /** PR title/body for intent checks; untrusted context. */
  prIntent?: { title: string; body: string };
  /** Policy provenance note (e.g. the PR changed its own review config). */
  policyNote?: string;
  /** The walkthrough posted before this delta; untrusted, used to reconcile. */
  priorWalkthrough?: string;
  priorFindings?: readonly PriorFindingContext[];
  /**
   * True when `baseRef` is the last reviewed SHA. Prior findings whose anchor
   * line is outside this diff's changed ranges are still open and are carried
   * into the report (D13/F2).
   */
  deltaReview?: boolean;
}

export interface ReviewDiagnostics {
  outcomes: readonly ToolOutcome[];
  /** Tools that actually ran (ok or failed), not ones skipped for lack of a manifest. */
  attempted: readonly ToolOutcome[];
  /** Every attempted tool crashed and nothing else can be trusted. */
  allAttemptedFailed: boolean;
  suggestionsDropped: number;
  /** Paths in this diff. */
  changedPaths: readonly string[];
  /** Per-path right-side changed ranges in this diff; the fixed-reply evidence. */
  changedRanges: readonly ChangedFileRanges[];
}

export interface ReviewLocalResult {
  code: number;
  out: string;
  report: ReviewReport;
  diagnostics: ReviewDiagnostics;
}

export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelOutputError";
  }
}

export interface ParsedModelReview {
  oneLine: string;
  walkthrough: {
    files: ReviewReport["walkthrough"]["files"];
    diagram: string;
    risks: string[];
    assessment: string[];
  };
  findings: Finding[];
  dropped: number;
  suggestionsDropped: number;
  /** The model omitted walkthrough; the pipeline generates files and diagram. */
  walkthroughMissing: boolean;
}

export interface ParsedFinding {
  finding: Finding;
  suggestionDropped: boolean;
}
