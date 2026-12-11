/**
 * HiveAdapter factory.
 *
 * The adapter is assembled from per-concern slices; each slice is typed as a
 * `Pick` of `HiveAdapter`, so the composed object is checked against the full
 * interface at this seam.
 *
 * @module beads/adapter/create
 */

import type { DatabaseAdapter } from "../../types/database.js";
import type { HiveAdapter } from "../../types/hive-adapter.js";
import { cellOperations } from "./cells.js";
import { queryOperations } from "./queries.js";
import { relationOperations } from "./relations.js";
import { schemaOperations } from "./schema.js";
import { sessionOperations } from "./sessions.js";

/**
 * Create a HiveAdapter instance
 *
 * @param db - DatabaseAdapter instance (libSQL, SQLite, etc.)
 * @param projectKey - Project identifier (typically the project path)
 * @returns HiveAdapter interface
 */
export function createHiveAdapter(
  db: DatabaseAdapter,
  projectKey: string,
): HiveAdapter {
  return {
    ...cellOperations(db),
    ...relationOperations(db),
    ...queryOperations(db),
    ...schemaOperations(db, projectKey),
    ...sessionOperations(db),
  };
}
