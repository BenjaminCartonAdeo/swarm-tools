/**
 * Tombstone constants for the 3-way JSONL merge.
 *
 * @module beads/merge/constants
 */

/** Default TTL for tombstones (30 days) */
export const DEFAULT_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Minimum TTL for tombstones (7 days) - safety limit */
export const MIN_TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Clock skew grace period (1 hour) - added to TTL for distributed systems */
export const CLOCK_SKEW_GRACE_MS = 60 * 60 * 1000;

/** Tombstone status constant */
export const STATUS_TOMBSTONE = "tombstone";
