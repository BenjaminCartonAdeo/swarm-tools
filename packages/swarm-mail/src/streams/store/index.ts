/**
 * Event store — public surface, split by concern:
 *
 * - `adapter-cache.ts` adapter cache, lifecycle and global-path guard
 * - `events.ts`        append / read / replay / idempotency lookup
 * - `projections.ts`   materialized view updates
 * - `operations.ts`    registerAgent / sendMessage / reserveFiles
 *
 * @module streams/store
 */

export {
  clearAdapterCache,
  closeAndClearAdapterCache,
  getOrCreateAdapter,
  getSwarmMailDatabaseAdapter,
} from "./adapter-cache.js";
export {
  findEventByOperationId,
  appendEvent,
  appendEvents,
  readEvents,
  getLatestSequence,
  replayEvents,
  replayEventsBatched,
} from "./events.js";
export { registerAgent, sendMessage, reserveFiles } from "./operations.js";
