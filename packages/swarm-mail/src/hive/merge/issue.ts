/**
 * Apply phase for a single issue (no tombstones involved).
 *
 * @module beads/merge/issue
 */

import type { CellExport } from "../jsonl.js";
import {
  mergeComments,
  mergeDependencies,
  mergeField,
  mergeFieldByUpdatedAt,
  mergeLabels,
  mergePriority,
  mergeStatus,
} from "./fields.js";
import { maxTime } from "./time.js";

/**
 * Merge a single issue across base/left/right
 *
 * Returns merged issue and optional conflict marker.
 */
export function mergeIssue(
  base: CellExport,
  left: CellExport,
  right: CellExport
): { merged: CellExport; conflict: string } {
  const merged: CellExport = {
    id: base.id,
    title: "", // Will be set below
    status: "open", // Will be set below
    priority: 0, // Will be set below
    issue_type: base.issue_type,
    created_at: base.created_at,
    updated_at: "", // Will be set below
    dependencies: [],
    labels: [],
    comments: [],
  };

  // Merge title - latest updated_at wins
  merged.title = mergeFieldByUpdatedAt(
    base.title,
    left.title,
    right.title,
    left.updated_at,
    right.updated_at
  ) ?? left.title;

  // Merge description - latest updated_at wins
  merged.description = mergeFieldByUpdatedAt(
    base.description,
    left.description,
    right.description,
    left.updated_at,
    right.updated_at
  );

  // Merge status - closed wins over open
  merged.status = mergeStatus(base.status, left.status, right.status) as CellExport["status"];

  // Merge priority - higher priority wins (lower number)
  merged.priority = mergePriority(base.priority, left.priority, right.priority);

  // Merge issue_type - left wins on conflict
  merged.issue_type = mergeField(
    base.issue_type,
    left.issue_type,
    right.issue_type
  );

  // Merge updated_at - take the max
  merged.updated_at = maxTime(left.updated_at, right.updated_at) ?? left.updated_at;

  // Merge closed_at - only if status is closed
  if (merged.status === "closed") {
    merged.closed_at = maxTime(left.closed_at, right.closed_at);
  }

  // Merge assignee - left wins on conflict
  merged.assignee = mergeField(base.assignee, left.assignee, right.assignee);

  // Merge parent_id - left wins on conflict
  merged.parent_id = mergeField(base.parent_id, left.parent_id, right.parent_id);

  // Merge dependencies - union
  merged.dependencies = mergeDependencies(left.dependencies, right.dependencies);

  // Merge labels - union
  merged.labels = mergeLabels(left.labels, right.labels);

  // Merge comments - union
  merged.comments = mergeComments(left.comments, right.comments);

  // All conflicts are auto-resolved deterministically
  return { merged, conflict: "" };
}
