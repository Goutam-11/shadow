/**
 * Facade for the verifier pass (P2, issue #22). The implementation lives in
 * `src/verify/`; the pipeline imports it through this path, like every other
 * domain folder.
 */
export * from "./verify/index.ts";
