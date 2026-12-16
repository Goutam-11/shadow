import type { DiffFile } from "../git.ts";
import type { RepoContext } from "../context.ts";
import { ModelError, type ModelClient, type ModelUsage } from "../model.ts";
import { VERIFY_SYSTEM_PROMPT, buildVerifyPrompt } from "../prompt.ts";
import {
  sortFindings,
  type Confidence,
  type Finding,
  type VerificationRecord,
} from "../report.ts";

/**
 * P2 (#22): the verifier pass. One extra model call tries to refute the
 * candidate findings a review produced. It can only remove a candidate or
 * lower its confidence — never add a finding, a line, or a severity.
 *
 * The verifier is a second model call, so any failure (including a request
 * guard refusing the call) propagates: a review never silently skips
 * verification. Verdicts are recorded on the report for audit.
 */

/**
 * 5–8 candidates per review per the roadmap; 6 keeps the verifier prompt small
 * while covering a typical blocker + major set. Ordered by severity, so a
 * blocker is always verified before a major.
 */
export const MAX_VERIFY_CANDIDATES = 6;

/** One answer per candidate; the `VerificationRecord` shape lives in report types. */
export type VerdictRecord = VerificationRecord;

export interface VerificationOutcome {
  /** One record per candidate, in candidate order. */
  verdicts: VerdictRecord[];
  /** HTTP requests the pass spent, retries included (D5 accounting). */
  requests: number;
  usage: ModelUsage;
}

/**
 * Candidates are model blockers and majors only: tool findings are deterministic
 * evidence, and minors/nits never justify a second call.
 */
export function selectVerifyCandidates(
  findings: readonly Finding[],
  max: number = MAX_VERIFY_CANDIDATES,
): Finding[] {
  const candidates = findings.filter(
    (finding) => finding.severity === "blocker" || finding.severity === "major",
  );
  return sortFindings(candidates).slice(0, Math.max(0, max));
}

export async function verifyCandidates(input: {
  candidates: readonly Finding[];
  files: readonly DiffFile[];
  /** Deterministic findings inside the diff; passed as evidence, never verified. */
  toolFindings: readonly Finding[];
  /** Bounded read-only repo context excerpts; untrusted evidence. */
  context?: RepoContext;
  /** PR title/body; untrusted intent context. */
  prIntent?: { title: string; body: string };
  modelClient: ModelClient;
}): Promise<VerificationOutcome> {
  if (input.candidates.length === 0) {
    return { verdicts: [], requests: 0, usage: { inputTokens: 0, outputTokens: 0 } };
  }

  // Deliberately uncaught: a model or guard failure must surface as a failed
  // review, not as a review that quietly skipped verification.
  const response = await input.modelClient.complete({
    system: VERIFY_SYSTEM_PROMPT,
    user: buildVerifyPrompt({
      candidates: input.candidates,
      files: input.files,
      toolFindings: input.toolFindings,
      ...(input.context === undefined ? {} : { context: input.context }),
      ...(input.prIntent === undefined ? {} : { prIntent: input.prIntent }),
    }),
  });

  return {
    verdicts: parseVerdicts(response.content, input.candidates, response.attempts),
    requests: response.attempts,
    usage: response.usage,
  };
}

/**
 * Validate untrusted verifier output. Unknown ids are dropped; repeated ids
 * keep the first verdict; paths, lines and any other field are ignored. A
 * candidate the verifier did not answer is recorded as `uncertain`, so an
 * incomplete response downgrades rather than silently confirms.
 */
export function parseVerdicts(
  content: string,
  candidates: readonly Finding[],
  attempts: number,
): VerdictRecord[] {
  const root = extractVerifierJson(content, attempts);
  if (!isRecord(root) || !Array.isArray(root.verdicts)) {
    throw new ModelError("verifier output must be a JSON object with a verdicts array", attempts);
  }

  const candidateIds = new Set(candidates.map((candidate) => candidate.id));
  const byId = new Map<string, VerdictRecord>();
  for (const raw of root.verdicts) {
    if (!isRecord(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id : undefined;
    if (id === undefined || !candidateIds.has(id)) continue;
    if (byId.has(id)) continue;
    if (raw.verdict !== "confirmed" && raw.verdict !== "rejected" && raw.verdict !== "uncertain") {
      continue;
    }
    const reason =
      typeof raw.reason === "string" && raw.reason.trim() !== ""
        ? clip(raw.reason.replace(/\s+/g, " ").trim(), 240)
        : "no reason given";
    byId.set(id, { id, verdict: raw.verdict, reason });
  }

  return candidates.map(
    (candidate) =>
      byId.get(candidate.id) ?? {
        id: candidate.id,
        verdict: "uncertain",
        reason: "the verifier returned no verdict for this candidate",
      },
  );
}

export interface AppliedVerification {
  findings: Finding[];
  removed: Finding[];
}

/**
 * Apply verdicts to the candidate list, preserving every other finding.
 * `rejected` drops the candidate; `uncertain` lowers its confidence one step;
 * `confirmed` keeps it unchanged. No field other than `confidence` is touched,
 * so the verifier cannot add lines or rewrite a finding.
 */
export function applyVerdicts(
  findings: readonly Finding[],
  verdicts: readonly VerdictRecord[],
): AppliedVerification {
  const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
  const kept: Finding[] = [];
  const removed: Finding[] = [];

  for (const finding of findings) {
    const verdict = byId.get(finding.id);
    if (verdict === undefined) {
      kept.push(finding);
      continue;
    }
    if (verdict.verdict === "rejected") {
      removed.push(finding);
      continue;
    }
    kept.push(
      verdict.verdict === "uncertain"
        ? { ...finding, confidence: downgradeConfidence(finding.confidence) }
        : finding,
    );
  }

  return { findings: kept, removed };
}

/**
 * `src/report` has no confidence-ordering helper (only `SEVERITY_ORDER`), so
 * this is the one place a verifier downgrade moves the ladder.
 */
function downgradeConfidence(confidence: Confidence): Confidence {
  if (confidence === "high") return "medium";
  if (confidence === "medium") return "low";
  return "low";
}

function extractVerifierJson(content: string, attempts: number): unknown {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fenced?.[1] !== undefined) {
      try {
        return JSON.parse(fenced[1]);
      } catch {
        // fall through to the typed error
      }
    }
  }
  throw new ModelError("verifier output was not valid JSON", attempts);
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
