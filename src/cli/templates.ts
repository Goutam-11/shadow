/**
 * Checked-in templates used by `shadow init`. Embedded with Bun text imports
 * so `shadow init` works from the compiled single-file binary.
 */

import reviewTemplate from "./templates/review.yml" with { type: "text" };
import workflowTemplate from "./templates/shadow.yml" with { type: "text" };

export const INIT_REVIEW_TEMPLATE = reviewTemplate;
export const INIT_WORKFLOW_TEMPLATE = workflowTemplate;
