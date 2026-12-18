/**
 * The report is the contract between the pipeline, the CLI, the Action and the
 * skills. These types are the domain vocabulary; only `src/report/` serialises
 * them (single-writer rule). No runtime code lives here.
 */

export type Severity = "blocker" | "major" | "minor" | "nit";
export type Verdict = "request_changes" | "comment" | "clean";
/** Deterministic triage band; never model output (P6). */
export type MergeRisk = "minimal" | "low" | "moderate" | "high" | "critical";
export type Category = "bug" | "security" | "perf" | "maintainability" | "style" | "docs" | "test";
export type Confidence = "high" | "medium" | "low";

/** P2 (#22): one verifier answer per candidate. Audit only, never a severity. */
export type VerifyVerdict = "confirmed" | "rejected" | "uncertain";

export interface VerificationRecord {
  /** The candidate finding id; the verifier may not introduce any other id. */
  id: string;
  verdict: VerifyVerdict;
  reason: string;
}

export interface VerificationSummary {
  candidates: number;
  confirmed: number;
  rejected: number;
  uncertain: number;
  /** HTTP requests the verifier pass spent, retries included (D5 accounting). */
  requests: number;
  /** Every candidate's verdict, in candidate order; the audit trail. */
  verdicts: VerificationRecord[];
  /** Findings the verifier rejected; kept here so a dropped blocker is auditable. */
  dropped: Array<
    Pick<Finding, "id" | "path" | "line" | "severity" | "title"> & {
      verdict: "rejected";
      reason: string;
    }
  >;
}

export interface Finding {
  /** sha1(`${path}:${rule}:${normalise(title)}`).slice(0, 8); line is mutable metadata. */
  id: string;
  rule: string;
  severity: Severity;
  category: Category;
  path: string;
  /** In the NEW file, 1-based. */
  line: number;
  startLine?: number;
  side: "RIGHT" | "LEFT";
  title: string;
  body: string;
  evidence: string;
  suggestion?: { startLine: number; line: number; replacement: string };
  confidence: Confidence;
  /**
   * Present when a delta carried this unchanged prior finding into the report
   * (D13/F2). `anchor-unknown` means the prior comment no longer maps to a line
   * in the current file; `line` is then a placeholder and must not be used as
   * an annotation anchor.
   */
  carried?: "anchor-unchanged" | "anchor-unknown";
}

export type SkipReason =
  | "lockfile"
  | "generated"
  | "vendor"
  | "binary"
  | "ignored"
  | "env"
  | "prompt_budget"
  | "outside";

export interface ReviewReport {
  version: 1;
  tool: { name: "shadow"; version: string };
  target: {
    mode: "local" | "pr";
    owner?: string;
    repo?: string;
    number?: number;
    headSha: string;
    baseRef: string;
    mergeBase: string;
  };
  /** ISO 8601 UTC. */
  generatedAt: string;
  model: {
    id: string;
    provider: "opencode-go";
    inputTokens: number;
    outputTokens: number;
    /** Model HTTP requests this report spent, retries and the verifier included. */
    requests?: number;
  } | null;
  diff: {
    filesReviewed: number;
    filesSkipped: Array<{ path: string; reason: SkipReason }>;
    truncated: Array<{ path: string; keptLines: number; totalLines: number }>;
  };
  /** Repo-context retrieval (P1); absent when `review.context` is off. */
  context?: {
    files: number;
    lines: number;
    estimatedTokens: number;
    latencyMs: number;
  };
  summary: {
    verdict: Verdict;
    /** <= 500 chars: the verdict and the main reason. */
    oneLine: string;
    effort: 1 | 2 | 3 | 4 | 5;
    /** Display only: the check gate stays blocker-only (D10). */
    risk: MergeRisk;
    counts: Record<Severity, number>;
  };
  walkthrough: {
    files: Array<{ path: string; purpose: string; risk: "low" | "medium" | "high" }>;
    /** One mermaid block, no fences inside. */
    diagram: string;
    /** Tool notes and pipeline warnings; the model's assessment is separate. */
    risks: string[];
    /** Model's visible assessment: Change/Security/Correctness/Tests/Not verified. */
    assessment?: string[];
  };
  findings: Finding[];
  /** Present only when `review.verify: candidates` actually ran the pass. */
  verification?: VerificationSummary;
  error?: { stage: "model" | "tools" | "github"; message: string; tried: number };
}

export type ReportFormat = "md" | "json";

export interface EffortInput {
  changedLines: number;
  files: number;
  newFiles: number;
  touchesSecurity: boolean;
  touchesMigration: boolean;
  filesOutsideSrc: number;
}

/** Everything the merge-risk band may look at; all of it is pipeline state. */
export interface MergeRiskInput {
  counts: Record<Severity, number>;
  /** Findings whose category is `security`, at any severity. */
  securityFindings: number;
  skippedFiles: number;
  truncatedFiles: number;
  /** Evidence that the repo's tests actually executed; a skip or crash is not. */
  testsRan: boolean;
}

export interface WalkthroughDelta {
  kind: "delta" | "full";
  commits?: number;
  since?: string;
  reason?: "force-push" | "rerun" | "initial";
}

export interface WalkthroughExtras {
  marker: string;
  delta?: WalkthroughDelta;
  /** Findings whose inline post failed; listed so they are never lost. */
  inlineFailures?: readonly Finding[];
  /** Findings past the inline noise cap, listed collapsed. */
  extraFindings?: readonly Finding[];
  warnings?: readonly string[];
}
