/**
 * Replay of cell events into the materialized views (recovery/debug only).
 *
 * @module beads/store/replay
 */

import { eq, inArray } from "drizzle-orm";
import { withTiming } from "../../streams/index.js";
import type { DatabaseAdapter } from "../../types/database.js";
import { updateProjectionsDrizzle } from "../projections-drizzle.js";
import { readCellEventsDrizzle } from "./read.js";

/**
 * Replay cell events to rebuild materialized views
 *
 * Useful for:
 * - Recovering from projection corruption
 * - Migrating to new schema
 * - Debugging state issues
 *
 * Note: Unlike swarm-mail agent events, cell projections are NOT rebuilt
 * from events in normal operation (hybrid CRUD + audit trail model).
 * This function is for recovery/debugging only.
 *
 * @param options - Replay options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 * @returns Stats about replay operation
 */
export async function replayCellEvents(
  options: {
    projectKey?: string;
    fromSequence?: number;
    clearViews?: boolean;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<{ eventsReplayed: number; duration: number }> {
  return withTiming("replayCellEvents", async () => {
    const startTime = Date.now();
    const { toDrizzleDb } = await import("../../libsql.convenience.js");

    if (!dbOverride) {
      throw new Error(
        "[hive/store] dbOverride parameter is required. " +
        "PGlite getDatabase() has been removed. " +
        "Use createHiveAdapter() instead of calling replayCellEvents() directly."
      );
    }

    const swarmDb = toDrizzleDb(dbOverride);

    // Optionally clear cell-specific materialized views using Drizzle
    if (options.clearViews) {
      const { beads, beadComments, beadLabels, beadDependencies, blockedBeadsCache, dirtyBeads } =
        await import("../../db/schema/hive.js");

      if (options.projectKey) {
        // Clear for specific project using Drizzle
        // Get cell IDs for this project first
        const cellIds = await swarmDb
          .select({ id: beads.id })
          .from(beads)
          .where(eq(beads.project_key, options.projectKey));

        const cellIdList = cellIds.map(r => r.id);

        if (cellIdList.length > 0) {
          // Delete related data in proper order (foreign keys)
          await swarmDb.delete(beadComments).where(inArray(beadComments.cell_id, cellIdList));
          await swarmDb.delete(beadLabels).where(inArray(beadLabels.cell_id, cellIdList));
          await swarmDb.delete(beadDependencies).where(inArray(beadDependencies.cell_id, cellIdList));
          await swarmDb.delete(blockedBeadsCache).where(inArray(blockedBeadsCache.cell_id, cellIdList));
          await swarmDb.delete(dirtyBeads).where(inArray(dirtyBeads.cell_id, cellIdList));
          await swarmDb.delete(beads).where(eq(beads.project_key, options.projectKey));
        }
      } else {
        // Clear all cell views using Drizzle
        await swarmDb.delete(beadComments);
        await swarmDb.delete(beadLabels);
        await swarmDb.delete(beadDependencies);
        await swarmDb.delete(blockedBeadsCache);
        await swarmDb.delete(dirtyBeads);
        await swarmDb.delete(beads);
      }
    }

    // Read all cell events
    const events = await readCellEventsDrizzle(swarmDb, {
      projectKey: options.projectKey,
      afterSequence: options.fromSequence,
    });

    // Replay each event through projections
    for (const event of events) {
      // Cast to any to match projections' loose event type
      await updateProjectionsDrizzle(swarmDb, event as any);
    }

    return {
      eventsReplayed: events.length,
      duration: Date.now() - startTime,
    };
  });
}
