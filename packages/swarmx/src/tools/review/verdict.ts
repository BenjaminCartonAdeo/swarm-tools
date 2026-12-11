/** Resolves the reviewer's verdict for `swarm_review_feedback`. */
import type { ReviewVerdict } from "../../workunit/store/types";

export type { ReviewVerdict };

/**
 * Resolves the review verdict from the compatibility `status` and an optional
 * explicit `verdict`. An explicit, recognized verdict wins. Otherwise the
 * status maps directly, and `unverifiable` (or anything unrecognized) resolves
 * to `needs_changes`: a missing verification is not a pass.
 */
export function resolveReviewVerdict(status: string, explicit?: string): ReviewVerdict {
  if (explicit === "approved" || explicit === "needs_changes" || explicit === "rejected") {
    return explicit;
  }
  if (status === "approved") return "approved";
  if (status === "rejected") return "rejected";
  return "needs_changes";
}

/** Maps a verdict to the decision event type it emits. */
export function decisionTypeFor(
  verdict: ReviewVerdict,
): "review_approved" | "review_needs_changes" | "review_rejected" {
  if (verdict === "approved") return "review_approved";
  if (verdict === "rejected") return "review_rejected";
  return "review_needs_changes";
}
