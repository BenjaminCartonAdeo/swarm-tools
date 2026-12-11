/**
 * Event store (Drizzle) — public surface, split by concern:
 *
 * - `events.ts`      append / read / latest sequence
 * - `projections.ts` materialized view updates and replay repair
 * - `wrappers.ts`    DatabaseAdapter convenience wrappers
 *
 * @module streams/store-drizzle
 */

export {
  appendEventDrizzle,
  readEventsDrizzle,
  getLatestSequenceDrizzle,
} from "./events.js";
export { repairKeyedProjectionDrizzle } from "./projections.js";
export {
  getOrCreateAdapter,
  appendEvent,
  readEvents,
  getLatestSequence,
} from "./wrappers.js";
