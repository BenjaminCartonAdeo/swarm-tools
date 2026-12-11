/**
 * JSONL string wrapper around the 3-way merge.
 *
 * @module beads/merge/jsonl
 */

import type { CellExport } from "../jsonl.js";
import { merge3Way } from "./index.js";
import type { MergeOptions } from "./types.js";

/**
 * Merge JSONL strings (convenience wrapper)
 *
 * @param baseJsonl - Base JSONL string
 * @param leftJsonl - Left JSONL string
 * @param rightJsonl - Right JSONL string
 * @param options - Merge options
 * @returns Merged JSONL string
 */
export function mergeJsonl(
  baseJsonl: string,
  leftJsonl: string,
  rightJsonl: string,
  options: MergeOptions = {}
): { jsonl: string; conflicts: string[] } {
  // Import parseJSONL dynamically to avoid circular dependency
  const parseJSONL = (jsonl: string): CellExport[] => {
    if (!jsonl || jsonl.trim() === "") return [];
    return jsonl
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as CellExport);
  };

  const base = parseJSONL(baseJsonl);
  const left = parseJSONL(leftJsonl);
  const right = parseJSONL(rightJsonl);

  const { merged, conflicts } = merge3Way(base, left, right, options);

  // Serialize back to JSONL
  const jsonl = merged.map((bead) => JSON.stringify(bead)).join("\n");

  return { jsonl, conflicts };
}
