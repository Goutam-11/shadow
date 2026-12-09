import { contentUnchangedSince, readCommit } from "../git.ts";
import type { FeedbackEntry } from "../config.ts";
import type { Finding } from "../report.ts";

/**
 * Explicit dismissal memory (P5, #25): the `.review.yml` `feedback:` list plus
 * git is the whole store. Nothing is written by a review, so D11 stays
 * stateless; the deterministic filter below means a model that re-raises a
 * dismissed finding cannot get it into the report.
 */

export interface DismissalState {
  /** Entries that currently suppress findings. */
  active: FeedbackEntry[];
  /** Entries whose recorded path changed after `sha`; the finding may come back. */
  reopened: FeedbackEntry[];
  /** Entries whose `sha` is not in this clone; they are not applied. */
  unresolved: FeedbackEntry[];
}

/** Classify every entry against the working tree. Read-only; never writes a marker. */
export function resolveDismissals(
  entries: readonly FeedbackEntry[],
  cwd: string,
): DismissalState {
  const state: DismissalState = { active: [], reopened: [], unresolved: [] };

  for (const entry of entries) {
    if (entry.sha === undefined) {
      state.active.push(entry);
      continue;
    }
    if (readCommit(cwd, entry.sha) === undefined) {
      state.unresolved.push(entry);
      continue;
    }
    if (contentUnchangedSince(cwd, entry.path, entry.sha)) {
      state.active.push(entry);
    } else {
      state.reopened.push(entry);
    }
  }

  return state;
}

/**
 * The entry that dismisses a finding, when one does. `path` matches exactly and
 * `rule` matches the finding's rule id exactly when the entry carries one.
 */
export function dismissedBy(
  finding: Finding,
  active: readonly FeedbackEntry[],
): FeedbackEntry | undefined {
  return active.find(
    (entry) =>
      entry.path === finding.path && (entry.rule === undefined || entry.rule === finding.rule),
  );
}
