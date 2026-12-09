/**
 * Single in-process access point to Hive cells.
 *
 * Cell reads used to spawn the `swarm` CLI (`hive_cells`), which made effect
 * confirmation depend on a second process. They now go through the same global
 * database the plugin already holds, via `createHiveAdapter`.
 */
import { createHiveAdapter, type DatabaseAdapter, type HiveAdapter } from "swarm-mail";

import type { ProjectPath } from "./project-path.js";

/** One adapter per (database, project path); adapters are stateless over `db`. */
const adapters = new WeakMap<DatabaseAdapter, Map<string, HiveAdapter>>();

/**
 * Returns the memoized Hive adapter for a database and project path.
 *
 * @param db - the shared swarm database adapter.
 * @param projectPath - canonical project root branding the cell namespace.
 */
export function hiveFor(db: DatabaseAdapter, projectPath: ProjectPath): HiveAdapter {
  let byPath = adapters.get(db);
  if (byPath === undefined) {
    byPath = new Map();
    adapters.set(db, byPath);
  }
  const existing = byPath.get(projectPath);
  if (existing !== undefined) return existing;
  const adapter = createHiveAdapter(db, projectPath);
  byPath.set(projectPath, adapter);
  return adapter;
}
