/**
 * External deterministic tools. This module may spawn tools, never git and
 * never the model. Every failure is downgraded to a note; a crashed tool must
 * never fail the review (D12, D27).
 *
 * This is a thin facade: the implementation lives in `./tools/`, split by
 * concern and one module per tool.
 */
export {
  MAX_TOOL_FINDINGS_PER_TOOL,
  MAX_TOOL_FINDINGS_TOTAL,
  OSV_TARGET_BASENAMES,
  TOOL_NAMES,
  TOOL_PINS,
  isOsvTarget,
  osvFindings,
  runTools,
  type RunToolsOptions,
  type TestEvidence,
  type TestStatus,
  type ToolName,
  type ToolOutcome,
  type ToolOutcomeName,
  type ToolPaths,
  type ToolsResult,
} from "./tools/index.ts";
