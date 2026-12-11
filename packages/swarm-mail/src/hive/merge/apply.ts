/**
 * Apply phase: resolve one merge plan into an output bead (or a conflict).
 *
 * @module beads/merge/apply
 */

import type { CellExport } from "../jsonl.js";
import type { MergePlan } from "./diff.js";
import { mergeIssue } from "./issue.js";
import { isTombstone, pickTombstoneWinner } from "./tombstones.js";

/** Outcome of applying one plan: a bead, a conflict, or nothing at all. */
export interface AppliedPlan {
  merged: CellExport | null;
  conflict: string | null;
}

const NOTHING: AppliedPlan = { merged: null, conflict: null };

/**
 * Merge two live sides against an empty base ("added in both" case).
 * Conflicts are auto-resolved, so the conflict marker is ignored here.
 */
function mergeAddedBoth(left: CellExport, right: CellExport): AppliedPlan {
  const emptyBase: CellExport = {
    id: left.id,
    title: "",
    status: "open",
    priority: 0,
    issue_type: left.issue_type,
    created_at: left.created_at,
    updated_at: left.created_at,
    dependencies: [],
    labels: [],
    comments: [],
  };
  const { merged } = mergeIssue(emptyBase, left, right);
  return { merged, conflict: null };
}

/** Resolve one issue key using its plan and the tombstone TTL. */
export function applyPlan(plan: MergePlan, ttl: number): AppliedPlan {
  switch (plan.kind) {
    case "all-three": {
      const winner = pickTombstoneWinner(plan.left, plan.right, ttl);
      if (winner) return { merged: winner, conflict: null };
      const { merged, conflict } = mergeIssue(plan.base, plan.left, plan.right);
      return conflict ? { merged: null, conflict } : { merged, conflict: null };
    }
    case "added-both": {
      const winner = pickTombstoneWinner(plan.left, plan.right, ttl);
      return winner ? { merged: winner, conflict: null } : mergeAddedBoth(plan.left, plan.right);
    }
    case "deleted-right":
      // Tombstones must be preserved; otherwise deletion wins over modification.
      return isTombstone(plan.left) ? { merged: plan.left, conflict: null } : NOTHING;
    case "deleted-left":
      return isTombstone(plan.right) ? { merged: plan.right, conflict: null } : NOTHING;
    case "added-left":
      return { merged: plan.left, conflict: null };
    case "added-right":
      return { merged: plan.right, conflict: null };
    case "dropped":
      return NOTHING;
  }
}
