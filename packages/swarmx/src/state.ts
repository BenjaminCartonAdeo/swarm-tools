/**
 * Mission state persistence and the idempotent dispatch ledger.
 *
 * Storage is scoped per plugin (not per session), so every document is
 * namespaced by project and by its own identity:
 *
 *   - `mission:<project>:<session>`    one mission document
 *   - `attempt:<project>:<callID>`     one dispatch ledger entry (exact-once)
 *   - `assignment:<project>:<cell>`    the agent assigned to a cell
 *
 * WorkUnit owns the lifecycle. This KV view is a read-only fallback kept for
 * the legacy import: the only write left is the migration tombstone.
 *
 * The implementation is split by concern under `./state/`; this module keeps
 * the public surface unchanged.
 */

export {
  ASSIGNMENT_KEY_PREFIX,
  ATTEMPT_KEY_PREFIX,
  assignmentKey,
  attemptKey,
  BUDGET_KEY_PREFIX,
  budgetKey,
  MISSION_KEY_PREFIX,
  missionKey,
} from "./state/storage";
export type {
  MissionScanEntry,
  MissionScanOptions,
  MissionScanResult,
  MissionStorageLike,
} from "./state/storage";

export {
  createTombstoneGuardedStorage,
  isLegacyLifecycleTombstoned,
  LEGACY_TOMBSTONE_PREFIX,
  LEGACY_TOMBSTONE_PROJECT_SESSION,
  LegacyLifecycleReadOnlyError,
  LegacyLifecycleTombstonedError,
  legacyTombstoneKey,
  lifecycleKeyScope,
  listProjectLifecycleKeys,
} from "./state/tombstone";

export {
  createMissionState,
  createMissionStateStore,
  DEFAULT_WORKER_SHARE,
  normalizeBudget,
  readMission,
  selectMissionSummary,
} from "./state/missions";
export type {
  LegacyMissionStateStore,
  MissionStateStoreOptions,
  MissionStore,
} from "./state/missions";

export {
  attemptBelongsToMission,
  isConsolidationCellFinished,
  listAttempts,
  selectCells,
  selectPendingOrphans,
  selectReadyCells,
} from "./state/attempts";

export { listAssignments } from "./state/assignments";
export type { AssignmentOwner } from "./state/assignments";

export { createLegacyLifecycleStore } from "./state/legacy";
export type {
  LegacyAssignment,
  LegacyBuildLock,
  LegacyCleanupClaim,
  LegacyLifecycleReader,
  LegacyLifecycleStore,
  LegacyPendingCompletion,
  LegacyReviewReceipt,
} from "./state/legacy";
