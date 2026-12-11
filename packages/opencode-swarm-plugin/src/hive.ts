/**
 * Hive Module - Type-safe wrappers using HiveAdapter
 *
 * This module provides validated, type-safe operations for the Hive
 * issue tracker using the HiveAdapter from swarm-mail.
 *
 * Key principles:
 * - Use HiveAdapter for all operations (no CLI commands)
 * - Validate all inputs with Zod schemas
 * - Throw typed errors on failure
 * - Support atomic epic creation with rollback
 *
 * IMPORTANT: Call setHiveWorkingDirectory() before using tools to ensure
 * operations run in the correct project directory.
 *
 * The implementation is split by concern under ./hive/; this file is the
 * stable public surface and re-exports every symbol for existing importers.
 */
export * from "./hive/working-dir.js";
export * from "./hive/errors.js";
export * from "./hive/directory.js";
export * from "./hive/migration.js";
export * from "./hive/adapter.js";
export * from "./hive/tools/cells.js";
export * from "./hive/tools/epics.js";
export * from "./hive/tools/sync.js";
export * from "./hive/deprecated-beads.js";

import {
  hive_create,
  hive_query,
  hive_update,
  hive_close,
  hive_start,
  hive_cells,
} from "./hive/tools/cells.js";
import {
  hive_create_epic,
  hive_ready,
} from "./hive/tools/epics.js";
import {
  hive_projects,
  hive_sync,
  hive_link_thread,
  hive_session_start,
  hive_session_end,
} from "./hive/tools/sync.js";

// ============================================================================
// Export all tools
// ============================================================================

export const hiveTools = {
  hive_create,
  hive_create_epic,
  hive_query,
  hive_update,
  hive_close,
  hive_start,
  hive_ready,
  hive_cells,
  hive_projects,
  hive_sync,
  hive_link_thread,
  hive_session_start,
  hive_session_end,
};
