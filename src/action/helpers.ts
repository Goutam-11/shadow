/** Shared formatting and error-message helpers for the action modules. */

export function short(sha: string): string {
  return sha.slice(0, 7);
}

export function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
