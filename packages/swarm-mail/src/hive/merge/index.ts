/**
 * Main 3-way merge driver.
 *
 * Sequenced as diff (index + classify) → apply (tombstone / field resolution).
 *
 * @module beads/merge
 */

import type { CellExport } from "../jsonl.js";
import { applyPlan } from "./apply.js";
import { DEFAULT_TOMBSTONE_TTL_MS } from "./constants.js";
import { classifyKey, indexSides } from "./diff.js";
import type { MergeOptions, MergeResult } from "./types.js";

/**
 * Perform 3-way merge of JSONL bead arrays
 *
 * @param base - Common ancestor (e.g., git merge-base)
 * @param left - Local changes (e.g., HEAD)
 * @param right - Remote changes (e.g., MERGE_HEAD)
 * @param options - Merge options
 * @returns Merged beads and any conflicts
 */
export function merge3Way(
  base: CellExport[],
  left: CellExport[],
  right: CellExport[],
  options: MergeOptions = {}
): MergeResult {
  const ttl = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
  const debug = options.debug ?? false;

  const indexes = indexSides(base, left, right);

  const result: CellExport[] = [];
  const conflicts: string[] = [];

  for (const key of indexes.keys) {
    const plan = classifyKey(
      indexes.base.get(key),
      indexes.left.get(key),
      indexes.right.get(key)
    );
    const applied = applyPlan(plan, ttl);
    if (applied.conflict) {
      conflicts.push(applied.conflict);
    } else if (applied.merged) {
      result.push(applied.merged);
    }
  }

  if (debug) {
  }

  return { merged: result, conflicts };
}
