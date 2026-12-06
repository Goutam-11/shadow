/**
 * Markers are the state store (D11). They are part of the GitHub interface and
 * therefore live with the serialisers, which are the only code allowed to
 * produce comment bodies.
 */

export const REVIEW_MARKER_PREFIX = "<!-- shadow:review v1 sha=";
export const ERROR_MARKER_PREFIX = "<!-- shadow:error v1 sha=";
export const FINDING_MARKER_PREFIX = "<!-- shadow:f=";
export const FIXED_MARKER_PREFIX = "<!-- shadow:fixed sha=";
export const DESCRIBE_MARKER = "<!-- shadow:describe -->";
/**
 * Comments and the check use the 16 px eye, not the mascot: the profile
 * collapses below 56 px. The mascot stays on the README and the App avatar.
 * See opendesign/mockups/shadow-logo/ for the two-tier brand sheet.
 */
export const SHADOW_LOGO_URL =
  "https://raw.githubusercontent.com/Goutam-11/shadow/main/assets/shadow-icon.svg";

/** One brand line for every comment type. */
export function brandLine(): string {
  return `<img src="${SHADOW_LOGO_URL}" width="16" height="16" alt=""> **shadow**`;
}

export function reviewMarker(headSha: string): string {
  return `${REVIEW_MARKER_PREFIX}${headSha} -->`;
}

export function errorMarker(headSha: string): string {
  return `${ERROR_MARKER_PREFIX}${headSha} -->`;
}

export function findingMarker(id: string): string {
  return `${FINDING_MARKER_PREFIX}${id} -->`;
}

export function fixedMarker(headSha: string): string {
  return `${FIXED_MARKER_PREFIX}${headSha} -->`;
}
