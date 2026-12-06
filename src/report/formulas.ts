import { createHash } from "node:crypto";

import type { EffortInput, Finding, MergeRisk, MergeRiskInput, Severity, Verdict } from "./types.ts";

/**
 * Pure formulas over findings: identity, counts, verdict, effort and order.
 * No rendering lives here, so a formula can be tested without markdown.
 */

/** Severity rank used by both the sort and every heading. */
export const SEVERITY_ORDER: readonly Severity[] = ["blocker", "major", "minor", "nit"];

export function findingId(path: string, rule: string, title: string): string {
  return createHash("sha1")
    .update(`${path}:${rule}:${normaliseTitle(title)}`)
    .digest("hex")
    .slice(0, 8);
}

export function countSeverities(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { blocker: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

export function verdictFor(counts: Record<Severity, number>): Verdict {
  if (counts.blocker >= 1 || counts.major >= 3) return "request_changes";
  if (counts.major >= 1) return "comment";
  if (counts.minor + counts.nit >= 1) return "comment";
  return "clean";
}

export function effortFor(input: EffortInput): 1 | 2 | 3 | 4 | 5 {
  const raw =
    input.changedLines / 60 +
    input.files * 0.4 +
    input.newFiles * 0.3 +
    (input.touchesSecurity || input.touchesMigration ? 1.5 : 0) +
    input.filesOutsideSrc * 0.5;
  const rounded = Math.floor(raw + 0.5);
  const clamped = Math.min(5, Math.max(1, rounded));
  return clamped as 1 | 2 | 3 | 4 | 5;
}

/**
 * Deterministic merge-risk band, from pipeline state only — the model is never
 * asked. A blocker alone is high; two blockers, or a blocker beside a security
 * finding or a truncated file, is critical. Any security finding is high, a
 * major or an unseen (truncated) file is moderate, and a skipped file, minor
 * noise or a test run that never happened keeps an otherwise clean diff out of
 * minimal. Display only: the check gate stays blocker-only.
 */
export function mergeRiskFor(input: MergeRiskInput): MergeRisk {
  const { blocker, major, minor, nit } = input.counts;
  const incomplete = input.securityFindings > 0 || input.truncatedFiles > 0;
  if (blocker >= 2 || (blocker >= 1 && incomplete)) return "critical";
  if (blocker >= 1 || major >= 3 || input.securityFindings > 0) return "high";
  if (major >= 1 || input.truncatedFiles > 0) return "moderate";
  if (input.skippedFiles > 0 || minor + nit > 0 || !input.testsRan) return "low";
  return "minimal";
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((left, right) => {
    const severity =
      SEVERITY_ORDER.indexOf(left.severity) - SEVERITY_ORDER.indexOf(right.severity);
    if (severity !== 0) return severity;
    if (left.path !== right.path) return left.path.localeCompare(right.path);
    return left.line - right.line;
  });
}

function normaliseTitle(title: string): string {
  return title.trim().toLowerCase();
}
