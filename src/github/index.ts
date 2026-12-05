/**
 * Public barrel for the GitHub module (facade: `src/github.ts`). The client is
 * the only code that mutates GitHub (single-writer rule); `types.ts` holds the
 * contract, `mappers.ts` the untrusted-payload mapping, `client.ts` the REST
 * transport and the `GitHubClient` implementation.
 */

export * from "./types.ts";
export { GitHubError } from "./errors.ts";
export { createGitHubClient } from "./client.ts";
