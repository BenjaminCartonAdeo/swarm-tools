/**
 * Cell event store — public surface.
 *
 * Split by concern:
 * - `errors.ts`     typed store errors
 * - `events.ts`     appends (plain, atomic cell_created, guarded close)
 * - `read.ts`       event reads
 * - `replay.ts`     projection replay (recovery/debug)
 * - `wrappers.ts`   DatabaseAdapter convenience wrappers
 * - `timestamps.ts` timestamp parsing
 *
 * @module beads/store
 */

export { CellCloseRejectedError, CellNotFoundError } from "./errors.js";
export { appendCellEventDrizzle } from "./events.js";
export { readCellEventsDrizzle, type ReadCellEventsOptions } from "./read.js";
export { appendCellEvent, readCellEvents } from "./wrappers.js";
export { replayCellEvents } from "./replay.js";
