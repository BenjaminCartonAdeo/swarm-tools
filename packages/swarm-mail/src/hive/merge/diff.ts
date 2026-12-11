/**
 * Diff phase: index the three sides by issue key and classify each key into a
 * merge plan.
 *
 * @module beads/merge/diff
 */

import type { CellExport } from "../jsonl.js";
import type { IssueKey } from "./types.js";

/**
 * Create a unique key for an issue
 *
 * Uses ID + createdAt for uniqueness. CreatedBy is optional but helps
 * disambiguate in edge cases.
 */
export function makeKey(cell: CellExport): string {
  // Use JSON for stable key generation
  const key: IssueKey = {
    id: cell.id,
    createdAt: cell.created_at,
    createdBy: undefined, // Not in our CellExport type, but could be added
  };
  return JSON.stringify(key);
}

/** Indexes of the three sides plus the union of their keys. */
export interface SideIndexes {
  base: Map<string, CellExport>;
  left: Map<string, CellExport>;
  right: Map<string, CellExport>;
  keys: Set<string>;
}

function indexSide(cells: CellExport[]): Map<string, CellExport> {
  const map = new Map<string, CellExport>();
  for (const cell of cells) {
    map.set(makeKey(cell), cell);
  }
  return map;
}

/** Build the per-side lookup maps and the union of their keys. */
export function indexSides(
  base: CellExport[],
  left: CellExport[],
  right: CellExport[]
): SideIndexes {
  const baseMap = indexSide(base);
  const leftMap = indexSide(left);
  const rightMap = indexSide(right);

  const keys = new Set<string>();
  for (const key of baseMap.keys()) keys.add(key);
  for (const key of leftMap.keys()) keys.add(key);
  for (const key of rightMap.keys()) keys.add(key);

  return { base: baseMap, left: leftMap, right: rightMap, keys };
}

/**
 * What to do for one issue key. The presence combinations mirror the original
 * if/else-if chain exactly; anything else is dropped.
 */
export type MergePlan =
  | { kind: "all-three"; base: CellExport; left: CellExport; right: CellExport }
  | { kind: "added-both"; left: CellExport; right: CellExport }
  | { kind: "deleted-right"; left: CellExport }
  | { kind: "deleted-left"; right: CellExport }
  | { kind: "added-left"; left: CellExport }
  | { kind: "added-right"; right: CellExport }
  | { kind: "dropped" };

/** Classify one issue key by its presence in base/left/right. */
export function classifyKey(
  baseBead: CellExport | undefined,
  leftBead: CellExport | undefined,
  rightBead: CellExport | undefined
): MergePlan {
  if (baseBead && leftBead && rightBead) {
    return { kind: "all-three", base: baseBead, left: leftBead, right: rightBead };
  }
  if (!baseBead && leftBead && rightBead) {
    return { kind: "added-both", left: leftBead, right: rightBead };
  }
  if (baseBead && leftBead && !rightBead) {
    return { kind: "deleted-right", left: leftBead };
  }
  if (baseBead && !leftBead && rightBead) {
    return { kind: "deleted-left", right: rightBead };
  }
  if (!baseBead && leftBead && !rightBead) {
    return { kind: "added-left", left: leftBead };
  }
  if (!baseBead && !leftBead && rightBead) {
    return { kind: "added-right", right: rightBead };
  }
  return { kind: "dropped" };
}
