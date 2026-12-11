/**
 * Adapter cache and lifecycle for the canonical global swarm-mail database.
 *
 * @module streams/store/adapter-cache
 */

import { getDatabasePath } from "../index";
import type { DatabaseAdapter } from "../../types/database";
import { createLibSQLAdapter } from "../../libsql";
import { createLibSQLStreamsSchema } from "../libsql-schema";

/**
 * Adapter cache to avoid creating multiple instances for the same project
 * Key: projectPath (or "global" for no projectPath)
 */
const adapterCache = new Map<string, DatabaseAdapter>();

/**
 * Clear the adapter cache (primarily for test isolation)
 *
 * In production, adapters are long-lived. In tests, call this in afterEach
 * to ensure each test gets a fresh database instance.
 *
 * @internal
 */
export function clearAdapterCache(): void {
  adapterCache.clear();
}

/** Close cached adapters, then clear the cache. @internal */
export async function closeAndClearAdapterCache(): Promise<void> {
  const adapters = [...adapterCache.values()];
  try {
    await Promise.all(adapters.map((adapter) => adapter.close?.() ?? Promise.resolve()));
  } finally {
    adapterCache.clear();
  }
}

/**
 * Get or create a DatabaseAdapter
 *
 * If dbOverride is provided, returns it directly (dependency injection).
 * Otherwise, creates/reuses a cached adapter for the given projectPath.
 *
 * CRITICAL: This function ALWAYS uses the global database path (~/.config/swarm-tools/swarm.db).
 * Local/project-specific databases are NOT supported. The projectPath parameter is only used
 * for triggering auto-migration of legacy local databases to the global database.
 *
 * @param dbOverride - Optional explicit adapter (for dependency injection)
 * @param projectPath - Optional project path (triggers auto-migration, but DB is always global)
 * @returns DatabaseAdapter instance
 *
 * @internal Exported for use by store-drizzle.ts to ensure adapter consistency
 */
export async function getOrCreateAdapter(
  dbOverride?: DatabaseAdapter,
  projectPath?: string,
): Promise<DatabaseAdapter> {
  // If explicit adapter provided, use it (dependency injection)
  if (dbOverride) {
    return dbOverride;
  }

  // CRITICAL: Always use "global" as cache key - we only have ONE database
  // The projectPath is only used for triggering auto-migration of legacy local DBs
  const cacheKey = "global";

  // Check cache
  const cached = adapterCache.get(cacheKey);
  if (cached) {
    // Self-healing: a caller may have closed the adapter directly (bypassing
    // clearAdapterCache/closeSwarmMailLibSQL). Drop the dead client and
    // create a fresh one instead of throwing CLIENT_CLOSED on next use.
    if (cached.isClosed?.()) {
      adapterCache.delete(cacheKey);
    } else {
      return cached;
    }
  }

  // Create new adapter - ALWAYS uses global path
  // getDatabasePath() returns ~/.config/swarm-tools/swarm.db and triggers
  // auto-migration if projectPath has a legacy local DB
  const dbPath = getDatabasePath(projectPath);

  // RUNTIME GUARD: Verify we're using the global database path
  // This prevents accidental creation of local databases
  const expectedGlobalPath = getDatabasePath(); // No projectPath = canonical global path
  if (dbPath !== expectedGlobalPath) {
    throw new Error(
      `[SwarmMail] RUNTIME GUARD VIOLATION: Attempted to create non-global database.\n` +
      `  Requested: ${dbPath}\n` +
      `  Expected:  ${expectedGlobalPath}\n` +
      `  All databases must use the global path: ~/.config/swarm-tools/swarm.db\n` +
      `  See: .hive/analysis/stray-database-audit.md`
    );
  }

  const adapter = await createLibSQLAdapter({ url: `file:${dbPath}` });

  // Initialize schema if needed
  await createLibSQLStreamsSchema(adapter);

  adapterCache.set(cacheKey, adapter);
  return adapter;
}

/**
 * Get the cached adapter for the canonical global swarm-mail database.
 *
 * @param projectPath - Optional project path for legacy database migration
 */
export function getSwarmMailDatabaseAdapter(
  projectPath?: string,
): Promise<DatabaseAdapter> {
  return getOrCreateAdapter(undefined, projectPath);
}
