/**
 * Derived cell status for mission status output (Design §3.6).
 *
 * The ledger wins over Hive: a cell with a live unit reports that unit's phase.
 * Hive only fills the gap for cells no unit has touched yet. Unmet Hive
 * dependency edges surface as `blocked_by`; Task 23 subtracts waived edges.
 */
import type { WorkUnitState } from "./schema.js";

export type DerivedStatus =
  | "not_started"
  | "running"
  | "in_review"
  | "finalizing"
  | "needs_changes"
  | "done"
  | "failed"
  | "blocked_by";

/** One derived status per unit state; a new state breaks the typecheck. */
const UNIT_STATUS: Record<WorkUnitState, DerivedStatus> = {
  RESERVED: "running",
  BOUND: "running",
  SUBMITTED: "in_review",
  IN_REVIEW: "in_review",
  REVIEW_BLOCKED: "in_review",
  APPROVED: "finalizing",
  PUBLISHING: "finalizing",
  RETURNING: "finalizing",
  DONE: "done",
  CHANGES_REQUESTED: "needs_changes",
  REJECTED: "failed",
  CANCELLED: "failed",
  ABANDONED: "failed",
  REVOKED: "failed",
  FAILED: "failed",
};

/**
 * Derives the status a coordinator should read for one cell.
 *
 * `hiveStatus` is the raw Hive cell status (`closed`, `open`, …) or `null` when
 * unknown; it is consulted only when no unit exists. A unit always wins.
 */
export function derivedCellStatus(input: {
  readonly hiveStatus: string | null;
  readonly unit: { readonly state: WorkUnitState } | null;
  readonly blockedBy: readonly string[];
}): DerivedStatus {
  if (input.unit !== null) return UNIT_STATUS[input.unit.state];
  if (input.hiveStatus === "closed") return "done";
  return input.blockedBy.length > 0 ? "blocked_by" : "not_started";
}
