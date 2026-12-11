/** Legacy lifecycle mapping: attempt evidence -> WorkUnit state. */
import type {
  LegacyPendingCompletion,
  LegacyReviewReceipt,
} from "../../state.js";
import type { DispatchAttempt } from "../../types.js";
import type { WorkUnitState } from "../schema.js";

export const LEGACY_TERMINAL_STATES = new Set<WorkUnitState>([
  "DONE", "CHANGES_REQUESTED", "REJECTED", "CANCELLED", "ABANDONED", "REVOKED", "FAILED",
]);

export interface Mapped {
  state: WorkUnitState;
  ambiguous: boolean;
}

export function mapAttempt(
  attempt: DispatchAttempt,
  completion: LegacyPendingCompletion | undefined,
  receipt: LegacyReviewReceipt | undefined,
): Mapped {
  const identified = attempt.workerSessionID !== undefined && attempt.dispatchToken !== undefined;
  // Completion overlays are later evidence than revokedAt: legacy finalization
  // and cancellation themselves set revokedAt, so they must win over REVOKED.
  if (completion?.canceled === true) return { state: "CANCELLED", ambiguous: false };
  if (completion?.finalized === true) return { state: "DONE", ambiguous: false };
  if (attempt.revokedAt !== undefined) return { state: "REVOKED", ambiguous: false };
  if (attempt.status === "failed") return { state: "FAILED", ambiguous: false };
  if (attempt.status === "aborted") return { state: "ABANDONED", ambiguous: false };
  if (attempt.status === "pending") {
    return attempt.workerSessionID === undefined
      ? { state: "RESERVED", ambiguous: false }
      : { state: "BOUND", ambiguous: !identified };
  }
  if (attempt.followup === true) return { state: "DONE", ambiguous: false };
  if (receipt !== undefined) return { state: receipt.approval === undefined ? "IN_REVIEW" : "APPROVED", ambiguous: false };
  if (completion !== undefined) return { state: "SUBMITTED", ambiguous: false };
  return { state: "BOUND", ambiguous: !identified };
}
