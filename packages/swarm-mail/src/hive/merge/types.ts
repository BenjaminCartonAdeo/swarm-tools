/**
 * Shared types for the 3-way JSONL merge.
 *
 * @module beads/merge/types
 */

import type { CellExport } from "../jsonl.js";

/**
 * Issue key for matching across base/left/right
 *
 * Uses ID + created_at + created_by for uniqueness (handles ID collisions)
 */
export interface IssueKey {
  id: string;
  createdAt: string;
  createdBy?: string;
}

/**
 * Merge result
 */
export interface MergeResult {
  /** Successfully merged beads */
  merged: CellExport[];
  /** Conflict markers (for manual resolution if needed) */
  conflicts: string[];
}

/**
 * Merge options
 */
export interface MergeOptions {
  /** Custom tombstone TTL in milliseconds (default: 30 days) */
  tombstoneTtlMs?: number;
  /** Enable debug logging */
  debug?: boolean;
}
