/**
 * Tombstone detection and tombstone-vs-live resolution.
 *
 * @module beads/merge/tombstones
 */

import type { CellExport } from "../jsonl.js";
import { CLOCK_SKEW_GRACE_MS, DEFAULT_TOMBSTONE_TTL_MS, STATUS_TOMBSTONE } from "./constants.js";
import { isTimeAfter } from "./time.js";

/**
 * Check if a bead is a tombstone (soft-deleted)
 */
export function isTombstone(cell: CellExport): boolean {
  return cell.status === STATUS_TOMBSTONE;
}

/**
 * Check if a tombstone has expired (resurrection allowed)
 *
 * @param bead - The bead to check
 * @param ttlMs - TTL in milliseconds (default: 30 days)
 * @returns true if tombstone is expired, false otherwise
 */
export function isExpiredTombstone(
  cell: CellExport,
  ttlMs: number = DEFAULT_TOMBSTONE_TTL_MS
): boolean {
  // Non-tombstones never expire
  if (!isTombstone(cell)) {
    return false;
  }

  // Tombstones without closed_at are not expired (safety)
  // Note: In our model, closed_at serves as deleted_at for tombstones
  if (!cell.closed_at) {
    return false;
  }

  // Parse the deleted_at timestamp
  const deletedAt = new Date(cell.closed_at).getTime();
  if (Number.isNaN(deletedAt)) {
    // Invalid timestamp means not expired (safety)
    return false;
  }

  // Add clock skew grace period
  const effectiveTtl = ttlMs + CLOCK_SKEW_GRACE_MS;

  // Check if tombstone has exceeded TTL
  const expirationTime = deletedAt + effectiveTtl;
  return Date.now() > expirationTime;
}

/**
 * Merge two tombstones for the same issue
 *
 * The tombstone with later deleted_at (closed_at) wins.
 */
export function mergeTombstones(left: CellExport, right: CellExport): CellExport {
  // Handle empty closed_at
  if (!left.closed_at && !right.closed_at) return left; // Both invalid, left wins
  if (!left.closed_at) return right; // Left invalid, right wins
  if (!right.closed_at) return left; // Right invalid, left wins

  // Both valid - later deleted_at wins
  return isTimeAfter(left.closed_at, right.closed_at) ? left : right;
}

/**
 * Resolve a left/right pair where at least one side is a tombstone.
 *
 * Returns the winning side, or `null` when both sides are live and the caller
 * must run the regular field merge.
 */
export function pickTombstoneWinner(
  left: CellExport,
  right: CellExport,
  ttl: number
): CellExport | null {
  const leftTombstone = isTombstone(left);
  const rightTombstone = isTombstone(right);

  // Both are tombstones - later deletion wins
  if (leftTombstone && rightTombstone) {
    return mergeTombstones(left, right);
  }

  // Left is tombstone, right is live
  if (leftTombstone) {
    // Tombstone expired - resurrection allowed, otherwise tombstone wins
    return isExpiredTombstone(left, ttl) ? right : left;
  }

  // Right is tombstone, left is live
  if (rightTombstone) {
    return isExpiredTombstone(right, ttl) ? left : right;
  }

  return null;
}
