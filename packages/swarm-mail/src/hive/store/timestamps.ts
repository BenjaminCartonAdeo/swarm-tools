/**
 * Timestamp parsing shared by the cell event store queries.
 *
 * @module beads/store/timestamps
 */

/**
 * Parse timestamp from database row.
 *
 * Timestamps are stored as BIGINT but parsed as JavaScript number.
 * Safe for dates before year 2286 (MAX_SAFE_INTEGER).
 */
export function parseTimestamp(timestamp: string | number): number {
  const ts = typeof timestamp === "string" ? parseInt(timestamp, 10) : timestamp;
  if (Number.isNaN(ts)) {
    throw new Error(`[BeadsStore] Invalid timestamp: ${timestamp}`);
  }
  return ts;
}
