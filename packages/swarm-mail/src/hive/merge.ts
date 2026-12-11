/**
 * 3-Way Merge Driver for Beads JSONL
 *
 * Ported from steveyegge/beads internal/merge/merge.go (MIT License)
 * Original by @neongreen: https://github.com/neongreen/mono/tree/main/beads-merge
 *
 * Features:
 * - 3-way merge of JSONL bead files
 * - Tombstone semantics (soft-delete wins over live, expired allows resurrection)
 * - Field-level merge with updated_at tiebreaker
 * - Deterministic conflict resolution (no manual intervention needed)
 *
 * ## Tombstone Rules
 * - Tombstone always wins over live issue (unless expired)
 * - Expired tombstones allow resurrection (live issue wins)
 * - Two tombstones: later deleted_at wins
 *
 * ## Field Merge Rules
 * - title/description: latest updated_at wins
 * - status: closed wins over open, tombstone wins over all
 * - priority: higher priority wins (lower number = more urgent)
 * - notes: concatenate on conflict
 * - dependencies: union (deduplicated)
 *
 * The implementation is split by phase under `./merge/`; this file is the
 * stable public surface and re-exports every symbol for existing importers.
 *
 * @module beads/merge
 */

export {
  DEFAULT_TOMBSTONE_TTL_MS,
  MIN_TOMBSTONE_TTL_MS,
  CLOCK_SKEW_GRACE_MS,
  STATUS_TOMBSTONE,
} from "./merge/constants.js";
export type { IssueKey, MergeResult, MergeOptions } from "./merge/types.js";
export { isTombstone, isExpiredTombstone } from "./merge/tombstones.js";
export { merge3Way } from "./merge/index.js";
export { mergeJsonl } from "./merge/jsonl.js";
