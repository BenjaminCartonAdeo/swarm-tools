/**
 * Query helpers of the HiveAdapter: next ready, in-progress, blocked and the
 * dirty markers.
 *
 * @module beads/adapter/queries
 */

import type { DatabaseAdapter } from "../../types/database.js";
import type { HiveAdapter } from "../../types/hive-adapter.js";
import {
  clearDirtyBead,
  getBlockedCells,
  getDirtyCells,
  getInProgressCells,
  getNextReadyCell,
  markBeadDirty,
} from "../projections.js";

/** Methods provided by this module. */
export type QueryOperations = Pick<
  HiveAdapter,
  | "getNextReadyCell"
  | "getInProgressCells"
  | "getBlockedCells"
  | "markDirty"
  | "getDirtyCells"
  | "clearDirty"
>;

/** Build the query-helper slice of the HiveAdapter. */
export function queryOperations(db: DatabaseAdapter): QueryOperations {
  return {
    // ============================================================================
    // Query Helpers
    // ============================================================================

    async getNextReadyCell(projectKeyParam, projectPath?) {
      return getNextReadyCell(db, projectKeyParam);
    },

    async getInProgressCells(projectKeyParam, projectPath?) {
      return getInProgressCells(db, projectKeyParam);
    },

    async getBlockedCells(projectKeyParam, projectPath?) {
      return getBlockedCells(db, projectKeyParam);
    },

    async markDirty(projectKeyParam, cellId, projectPath?) {
      await markBeadDirty(db, projectKeyParam, cellId);
    },

    async getDirtyCells(projectKeyParam, projectPath?) {
      return getDirtyCells(db, projectKeyParam);
    },

    async clearDirty(projectKeyParam, cellId, projectPath?) {
      await clearDirtyBead(db, projectKeyParam, cellId);
    },
  };
}
