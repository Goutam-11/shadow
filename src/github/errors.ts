/**
 * The error type this module throws. `status: 0` marks a transport or parse
 * failure; the `AUTH`/`PARSE` methods mark client-side failures.
 */
export class GitHubError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly body: string;

  constructor(input: { status: number; method: string; path: string; body: string; message?: string }) {
    super(input.message ?? `${input.method} ${input.path} failed with ${input.status}`);
    this.name = "GitHubError";
    this.status = input.status;
    this.method = input.method;
    this.path = input.path;
    this.body = input.body;
  }

  /** 403/404 on the checks API means `checks: write` is absent (M4). */
  get isChecksUnavailable(): boolean {
    if (this.status !== 403 && this.status !== 404) return false;
    return /check/i.test(`${this.path} ${this.body}`) || this.status === 403;
  }
}
