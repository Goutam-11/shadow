import type { ShadowConfig } from "../config.ts";
import type { ModelClient } from "../model.ts";
import type { PriorFindingSummary } from "../prompt.ts";
import type { Finding, ReportFormat, ReviewReport } from "../report.ts";
import type { ToolOutcome, ToolPaths } from "../tools.ts";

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
  priorFindings?: readonly PriorFindingSummary[];
}

export interface ReviewDiagnostics {
  outcomes: readonly ToolOutcome[];
  /** Tools that actually ran (ok or failed), not ones skipped for lack of a manifest. */
  attempted: readonly ToolOutcome[];
  /** Every attempted tool crashed and nothing else can be trusted. */
  allAttemptedFailed: boolean;
  suggestionsDropped: number;
  /** Paths in this diff; only these can be reconciled as fixed on a delta. */
  changedPaths: readonly string[];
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
