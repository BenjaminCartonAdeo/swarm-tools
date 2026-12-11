/**
 * Convenience wrappers that accept a `DatabaseAdapter` and convert it to a
 * Drizzle handle before delegating to the Drizzle implementations.
 *
 * @module beads/store/wrappers
 */

import { withTiming } from "../../streams/index.js";
import type { DatabaseAdapter } from "../../types/database.js";
import type { CellEvent } from "../events.js";
import { appendCellEventDrizzle } from "./events.js";
import { readCellEventsDrizzle, type ReadCellEventsOptions } from "./read.js";

/**
 * Append a cell event to the shared event store (convenience wrapper)
 *
 * Events are stored in the same `events` table as agent/message events.
 * Triggers updateProjections() to update materialized views.
 *
 * @param event - Cell event to append
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 * @returns Event with id and sequence number
 */
export async function appendCellEvent(
  event: CellEvent,
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<CellEvent & { id: number; sequence: number }> {
  const { toDrizzleDb } = await import("../../libsql.convenience.js");

  if (!dbOverride) {
    throw new Error(
      "[hive/store] dbOverride parameter is required. " +
      "PGlite getDatabase() has been removed. " +
      "Use createHiveAdapter() instead of calling appendCellEvent() directly."
    );
  }

  const swarmDb = toDrizzleDb(dbOverride);

  return appendCellEventDrizzle(swarmDb, event);
}

/**
 * Read cell events with optional filters (convenience wrapper)
 *
 * Queries the shared events table for cell events (type starts with "cell_").
 *
 * @param options - Filter options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 * @returns Array of cell events with id and sequence
 */
export async function readCellEvents(
  options: ReadCellEventsOptions = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<Array<CellEvent & { id: number; sequence: number }>> {
  return withTiming("readCellEvents", async () => {
    const { toDrizzleDb } = await import("../../libsql.convenience.js");

    if (!dbOverride) {
      throw new Error(
        "[hive/store] dbOverride parameter is required. " +
        "PGlite getDatabase() has been removed. " +
        "Use createHiveAdapter() instead of calling readCellEvents() directly."
      );
    }

    const swarmDb = toDrizzleDb(dbOverride);

    return readCellEventsDrizzle(swarmDb, options);
  });
}
