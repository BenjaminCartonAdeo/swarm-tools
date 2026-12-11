/**
 * One-shot import of the legacy KV lifecycle into the WorkUnit tables.
 *
 * The import is deterministic (stable ids, `ON CONFLICT(id) DO NOTHING` with identity
 * verification on replay), so it can run again safely; any other uniqueness conflict aborts
 * without tombstoning. A project tombstone short-circuits before any read. It never
 * terminalizes a live worker of an active mission because a record is old: ambiguous attempts
 * import as BOUND with `legacy_ambiguous`. Attempts of inactive missions reconcile to REVOKED.
 * The KV tombstone is written last, after every row landed.
 *
 * Implementation lives under `./migrate/`; this module keeps the public surface (barrel).
 */
export type { LegacyLifecycleReader, LegacyLifecycleStore } from "../state.js";
export type { LegacyImportResult } from "./migrate/runner.js";
export { migrateLegacyLifecycle } from "./migrate/runner.js";
export { LegacyImportConflictError, LegacyMissionConflictError } from "./migrate/errors.js";
