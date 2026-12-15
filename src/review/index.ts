/**
 * Public surface of the review pipeline. The root `src/review.ts` facade
 * re-exports exactly this module, so consumers keep importing from there.
 */

export { extractModelJson, parseModelReview, reindentReplacement } from "./parse.ts";
export { sanitiseDiagram, sanitiseMermaidLabels } from "./mermaid.ts";
export { buildReport, walkthroughFilesFor } from "./build.ts";
export { reviewLocal } from "./pipeline.ts";
export { ModelOutputError } from "./types.ts";
export type {
  ChangedFileRanges,
  ParsedModelReview,
  PriorFindingContext,
  ReviewDiagnostics,
  ReviewLocalOptions,
  ReviewLocalResult,
  ReviewTarget,
} from "./types.ts";
