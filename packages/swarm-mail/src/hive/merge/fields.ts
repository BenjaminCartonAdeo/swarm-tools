/**
 * Field-level merge rules (conflict resolution phase).
 *
 * @module beads/merge/fields
 */

import type { CellExport } from "../jsonl.js";
import { STATUS_TOMBSTONE } from "./constants.js";
import { isTimeAfter } from "./time.js";

/**
 * Standard 3-way merge for a field
 *
 * - If only left changed: use left
 * - If only right changed: use right
 * - If both changed to same: use that value
 * - If both changed differently: left wins (deterministic)
 */
export function mergeField<T>(base: T, left: T, right: T): T {
  if (base === left && base !== right) return right;
  if (base === right && base !== left) return left;
  // Both changed to same, or no change, or conflict - left wins
  return left;
}

/**
 * Merge field by updated_at timestamp (for title, description)
 *
 * On conflict, the side with later updated_at wins.
 */
export function mergeFieldByUpdatedAt(
  base: string | undefined,
  left: string | undefined,
  right: string | undefined,
  leftUpdatedAt: string,
  rightUpdatedAt: string
): string | undefined {
  // Standard 3-way for non-conflict cases
  if (base === left && base !== right) return right;
  if (base === right && base !== left) return left;
  if (left === right) return left;

  // True conflict: pick value from side with latest updated_at
  return isTimeAfter(leftUpdatedAt, rightUpdatedAt) ? left : right;
}

/**
 * Merge status with special rules
 *
 * - tombstone wins over all (handled at higher level, but safety here)
 * - closed wins over open
 * - otherwise standard 3-way
 */
export function mergeStatus(
  base: string | undefined,
  left: string | undefined,
  right: string | undefined
): string {
  // Safety: tombstone wins (shouldn't reach here normally)
  if (left === STATUS_TOMBSTONE || right === STATUS_TOMBSTONE) {
    return STATUS_TOMBSTONE;
  }

  // Closed wins over open (issues should stay closed)
  if (left === "closed" || right === "closed") {
    return "closed";
  }

  // Standard 3-way
  return mergeField(base ?? "open", left ?? "open", right ?? "open");
}

/**
 * Merge priority with special rules
 *
 * - 0 is treated as "unset" - explicit priority wins over 0
 * - On conflict, higher priority wins (lower number = more urgent)
 */
export function mergePriority(base: number, left: number, right: number): number {
  // Standard 3-way for non-conflict cases
  if (base === left && base !== right) return right;
  if (base === right && base !== left) return left;
  if (left === right) return left;

  // True conflict: handle 0 as "unset"
  if (left === 0 && right !== 0) return right;
  if (right === 0 && left !== 0) return left;

  // Both explicit - higher priority wins (lower number)
  return left < right ? left : right;
}

/**
 * Merge dependencies (union, deduplicated)
 */
export function mergeDependencies(
  left: CellExport["dependencies"],
  right: CellExport["dependencies"]
): CellExport["dependencies"] {
  const seen = new Set<string>();
  const result: CellExport["dependencies"] = [];

  for (const dep of left) {
    const key = `${dep.depends_on_id}:${dep.type}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(dep);
    }
  }

  for (const dep of right) {
    const key = `${dep.depends_on_id}:${dep.type}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(dep);
    }
  }

  return result;
}

/**
 * Merge labels (union, deduplicated)
 */
export function mergeLabels(left: string[], right: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const label of left) {
    if (!seen.has(label)) {
      seen.add(label);
      result.push(label);
    }
  }

  for (const label of right) {
    if (!seen.has(label)) {
      seen.add(label);
      result.push(label);
    }
  }

  return result;
}

/**
 * Merge comments (union by author+text, preserves order)
 */
export function mergeComments(
  left: CellExport["comments"],
  right: CellExport["comments"]
): CellExport["comments"] {
  const seen = new Set<string>();
  const result: CellExport["comments"] = [];

  for (const comment of left) {
    const key = `${comment.author}:${comment.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(comment);
    }
  }

  for (const comment of right) {
    const key = `${comment.author}:${comment.text}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(comment);
    }
  }

  return result;
}
