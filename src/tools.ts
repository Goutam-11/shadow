/**
 * External deterministic tools. This module may spawn tools, never git and
 * never the model. Every failure is downgraded to a note; a crashed tool must
 * never fail the review (D12, D27).
 *
 * This is a thin facade: the implementation lives in `./tools/`, split by
 * concern and one module per tool.
 */
export {
  OSV_TARGET_BASENAMES,
  TOOL_NAMES,
  TOOL_PINS,
  isOsvTarget,
  osvFindings,
  runTools,
  type RunToolsOptions,
  type ToolName,
  type ToolOutcome,
  type ToolPaths,
  type ToolsResult,
} from "./tools/index.ts";
