/**
 * Review area of the swarmx tool catalogue: `swarm_review`,
 * `swarm_review_feedback` and the private scoped-diff / verification-receipt
 * machinery they rely on.
 *
 * Behaviour is unchanged from the pre-split `catalog.ts` (Task 6, pass C2).
 * The implementation lives under `./review/`; this module is the public barrel.
 */
export { parseWorkerVerification } from "./review/diff";
export { executeReviewFeedback } from "./review/effects";
export { runReviewBackend } from "./review/backend";
