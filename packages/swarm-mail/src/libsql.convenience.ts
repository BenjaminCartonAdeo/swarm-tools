/**
 * LibSQL Convenience Layer - Simple API for libSQL users
 *
 * Parallel to pglite.ts - provides simplified interface for users who want
 * libSQL without manually setting up adapters.
 *
 * ## Simple API (this file)
 * ```typescript
 * import { getSwarmMailLibSQL } from '@opencode/swarm-mail';
 *
 * const swarmMail = await getSwarmMailLibSQL('/path/to/project');
 * await swarmMail.registerAgent(projectKey, 'agent-name');
 * ```
 *
 * ## Advanced API (adapter pattern)
 * ```typescript
 * import { createLibSQLAdapter, createSwarmMailAdapter } from '@opencode/swarm-mail';
 *
 * const db = await createLibSQLAdapter({ url: 'libsql://...' });
 * const swarmMail = createSwarmMailAdapter(db, '/path/to/project');
 * ```
 */

import type { Client } from "@libsql/client";
import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createSwarmMailAdapter } from "./adapter.js";
import { createDrizzleClient } from "./db/drizzle.js";
import type { SwarmDb } from "./db/client.js";
import { createLibSQLAdapter } from "./libsql.js";
import { createLibSQLMemorySchema } from "./memory/libsql-schema.js";
import { warnPGliteDeprecation } from "./pglite.js";
import { createLibSQLStreamsSchema } from "./streams/libsql-schema.js";
import type { SwarmMailAdapter } from "./types/adapter.js";
import type { DatabaseAdapter } from "./types/database.js";

/**
 * Global singleton instances cache
 *
 * Maps project path → SwarmMailAdapter instance.
 * Prevents duplicate connections to the same database.
 */
const instances = new Map<string, SwarmMailAdapter>();

/**
 * Get project-specific temporary directory name
 *
 * Creates a stable directory name:
 * `opencode-<project-name>-<hash>`
 *
 * When `repoIdentity` is supplied, both the name and the hash are derived from
 * it, so every worktree of the same clone resolves to the exact same directory
 * (and therefore the same Swarm Mail database). Without it, the legacy
 * path-keyed name is returned unchanged.
 *
 * @param projectPath - Absolute path to project or worktree
 * @param repoIdentity - Stable repository identity (see {@link hashProjectPath})
 * @returns Directory name (not full path)
 *
 * @example
 * ```typescript
 * getProjectTempDirName("/path/to/my-project");
 * // => "opencode-my-project-a1b2c3d4"
 *
 * // Two worktrees of the same clone share one directory:
 * getProjectTempDirName("/repo/feature-a", "/repo/main");
 * getProjectTempDirName("/repo/feature-b", "/repo/main");
 * // => both "opencode-main-<same-hash>"
 * ```
 */
export function getProjectTempDirName(
  projectPath: string,
  repoIdentity?: string,
): string {
  const identity = normalizeRepoIdentity(repoIdentity);
  // Derive the display name from the identity when available, otherwise two
  // worktrees with different directory names would still get different dirs
  // even though they hash to the same value.
  const nameSource = identity ?? projectPath;
  const projectName = basename(nameSource).replace(/\.git$/, "");
  const hash = hashProjectPath(projectPath, identity);

  // Sanitize project name for filesystem
  const safeName = projectName
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32); // Prevent excessively long names

  return `opencode-${safeName}-${hash}`;
}

/**
 * Trim a repository identity, treating blank strings as absent
 *
 * @param repoIdentity - Candidate identity
 * @returns Trimmed identity or undefined
 */
function normalizeRepoIdentity(
  repoIdentity?: string,
): string | undefined {
  const trimmed = repoIdentity?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Hash a project path (or repository identity) to 8-character hex string
 *
 * Uses SHA-256 truncated to 8 chars for disambiguation.
 *
 * **Repository identity (preferred):** when `repoIdentity` is supplied, the
 * hash is keyed by that stable string instead of the raw path. Pass the
 * canonical main-repository path, the remote URL, or any other stable ID.
 * Two worktrees of the same clone then share one Swarm Mail database instead
 * of each getting their own.
 *
 * **Path fallback:** callers that only have a path keep the legacy
 * path-keyed hash (`sha256(projectPath)`), so existing databases remain
 * discoverable. Note that worktrees without an identity still get separate
 * databases.
 *
 * **Migration from path-keyed directories:** switching a project to
 * identity-keyed hashing changes the directory name. Existing `*.db` files
 * remain under the legacy `opencode-<name>-<pathHash>` directory (for example
 * the PGlite/libSQL files used by `swarm migrate`). Alias or migrate them
 * before removing the old directory, e.g.:
 *
 * ```bash
 * ln -s "$TMPDIR/opencode-myproj-<pathHash>" "$TMPDIR/opencode-main-<identityHash>"
 * # or copy the files over:
 * cp "$TMPDIR/opencode-myproj-<pathHash>"/*.db "$TMPDIR/opencode-main-<identityHash>/"
 * ```
 *
 * @param projectPath - Path to hash when no identity is supplied
 * @param repoIdentity - Stable repository identity (optional)
 * @returns 8-character hex hash
 *
 * @example
 * ```typescript
 * hashProjectPath("/repo/feature-a"); // legacy path-keyed hash
 * hashProjectPath("/repo/feature-a", "/repo/main");
 * hashProjectPath("/repo/feature-b", "/repo/main"); // same hash as above
 * ```
 */
export function hashProjectPath(
  projectPath: string,
  repoIdentity?: string,
): string {
  const key = normalizeRepoIdentity(repoIdentity) ?? projectPath;
  return createHash("sha256").update(key).digest("hex").slice(0, 8);
}

/**
 * Get SwarmMailAdapter for a project (singleton)
 *
 * Creates or returns existing adapter for the project.
 * Uses file-based libSQL database in system temp directory.
 *
 * **Singleton behavior:** Multiple calls with same path return same instance.
 *
 * @param projectPath - Absolute path to project (or undefined for global)
 * @returns SwarmMailAdapter instance
 *
 * @example
 * ```typescript
 * const swarmMail = await getSwarmMailLibSQL('/path/to/project');
 * await swarmMail.registerAgent(projectKey, 'agent-1');
 * ```
 */
export async function getSwarmMailLibSQL(
  projectPath?: string,
): Promise<SwarmMailAdapter> {
  const key = projectPath || "__global__";

  // Return existing instance if available - but only if its connection is
  // still open. Tests/callers may close an adapter directly via adapter.close(),
  // which bypasses closeSwarmMailLibSQL and leaves a dead client in the cache.
  // Self-heal by dropping the stale instance and recreating it below.
  const existing = instances.get(key);
  if (existing) {
    const existingDb = await existing.getDatabase();
    if (!existingDb.isClosed?.()) {
      return existing;
    }
    instances.delete(key);
  }

  // CRITICAL: Use the shared adapter cache from store.ts to ensure
  // all callers (sendSwarmMessage, getInbox, appendEvent) use the SAME adapter.
  // Fixes bug where sendSwarmMessage created a different adapter, causing empty inbox.
  const { getOrCreateAdapter } = await import("./streams/store.js");
  const db = await getOrCreateAdapter(undefined, projectPath);

  // Initialize memory schema (streams schema already initialized by getOrCreateAdapter)
  // Cast to access getClient() - we know this is a LibSQLAdapter
  await createLibSQLMemorySchema((db as any).getClient());

  const projectKey = projectPath || "global";
  const adapter = createSwarmMailAdapter(db, projectKey);

  // Cache instance
  instances.set(key, adapter);

  return adapter;
}

/**
 * Create in-memory SwarmMailAdapter for testing
 *
 * Uses `:memory:` database - no persistence.
 * Each call creates a new isolated instance.
 *
 * @param testId - Unique test identifier
 * @returns SwarmMailAdapter instance
 *
 * @example
 * ```typescript
 * const swarmMail = await createInMemorySwarmMailLibSQL('test-123');
 * // ... use for tests ...
 * await swarmMail.close();
 * ```
 */
export async function createInMemorySwarmMailLibSQL(
  testId: string,
): Promise<SwarmMailAdapter> {
  const db = await createLibSQLAdapter({ url: ":memory:" });

  // Initialize schemas
  await createLibSQLStreamsSchema(db);
  // Cast to access getClient() - we know this is a LibSQLAdapter
  await createLibSQLMemorySchema((db as any).getClient());

  return createSwarmMailAdapter(db, `test-${testId}`);
}

/**
 * Close SwarmMailAdapter for specific project
 *
 * Closes database connection and removes from singleton cache.
 *
 * @param projectPath - Project path (or undefined for global)
 */
export async function closeSwarmMailLibSQL(
  projectPath?: string,
): Promise<void> {
  const key = projectPath || "__global__";
  const instance = instances.get(key);

  if (instance) {
    await instance.close();
    instances.delete(key);
    
    // CRITICAL: Also clear from the shared adapter cache in store.ts
    // to prevent returning closed adapters on next getSwarmMailLibSQL call
    const { clearAdapterCache } = await import("./streams/store.js");
    clearAdapterCache();
  }
}

/**
 * Close all SwarmMailAdapter instances
 *
 * Useful for cleanup in tests or application shutdown.
 */
export async function closeAllSwarmMailLibSQL(): Promise<void> {
  const closePromises = Array.from(instances.values()).map((instance) =>
    instance.close(),
  );

  await Promise.all(closePromises);
  instances.clear();

  // CRITICAL: Also clear the shared adapter cache in store.ts.
  // The instances share the global DatabaseAdapter; closing them closes that
  // adapter, and a stale cache entry would hand a dead client to the next
  // getSwarmMailLibSQL/getHiveAdapter call (CLIENT_CLOSED).
  const { closeAndClearAdapterCache } = await import("./streams/store.js");
  await closeAndClearAdapterCache();
}

/**
 * Convert a DatabaseAdapter to a SwarmDb (Drizzle database)
 * 
 * This is useful when you have a DatabaseAdapter from getSwarmMailLibSQL()
 * but need a SwarmDb for the memory store.
 * 
 * @param adapter - DatabaseAdapter (must be a LibSQLAdapter internally)
 * @returns SwarmDb (Drizzle database)
 * @throws Error if adapter doesn't have getClient() method
 * 
 * @example
 * ```typescript
 * const swarmMail = await getSwarmMailLibSQL('/path/to/project');
 * const dbAdapter = await swarmMail.getDatabase();
 * const drizzleDb = toSwarmDb(dbAdapter);
 * 
 * // Now use drizzleDb with memory store
 * const store = createMemoryStore(drizzleDb);
 * ```
 */
export function toSwarmDb(adapter: DatabaseAdapter): SwarmDb {
  // LibSQLAdapter has a getClient() method that returns the underlying libSQL client
  const adapterWithClient = adapter as { getClient?: () => Client };
  if (!adapterWithClient.getClient) {
    throw new Error("DatabaseAdapter does not have getClient() method - must be a LibSQLAdapter");
  }
  return createDrizzleClient(adapterWithClient.getClient());
}

/**
 * Convert DatabaseAdapter OR PGlite to SwarmDb (Drizzle client)
 * 
 * Supports both:
 * - LibSQLAdapter (has getClient() method)
 * - PGlite (direct instance)
 * 
 * @param db - DatabaseAdapter or PGlite instance
 * @returns Drizzle client compatible with SwarmDb
 * 
 * @example
 * ```typescript
 * // Works with LibSQLAdapter
 * const adapter = await createLibSQLAdapter();
 * const drizzle = toDrizzleDb(adapter);
 * 
 * // Works with PGlite
 * const pglite = await getDatabase(projectPath);
 * const drizzle = toDrizzleDb(pglite);
 * ```
 */
export function toDrizzleDb(db: any): SwarmDb {
  // Check if it's a LibSQLAdapter (has getClient method)
  if (db && typeof db.getClient === 'function') {
    // LibSQL path - use existing createDrizzleClient
    return createDrizzleClient(db.getClient());
  }
  
  // Check if it's PGlite (has query and exec methods)
  if (db && typeof db.query === 'function' && typeof db.exec === 'function') {
    // DEPRECATED: PGlite path - warn and use drizzle-orm/pglite adapter
    warnPGliteDeprecation();
    const { drizzle } = require('drizzle-orm/pglite');
    const { schema } = require('./db/schema/index.js');
    return drizzle(db, { schema });
  }
  
  throw new Error('Database must be either LibSQLAdapter (with getClient()) or PGlite (with query/exec)');
}
