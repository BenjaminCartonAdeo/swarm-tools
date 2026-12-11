/**
 * Hive adapter singleton, exit hook and cell output formatting.
 *
 * Split out of src/hive.ts during the hive monolith split.
 */
import {
  FlushManager,
  createHiveAdapter,
  getSwarmMailLibSQL,
  importFromJSONL,
  type Cell as AdapterCell,
  type HiveAdapter,
} from "swarm-mail";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureHiveDirectory } from "./directory.js";

// ============================================================================
// Adapter Singleton
// ============================================================================

/**
 * Lazy singleton for HiveAdapter instances
 * Maps projectKey -> HiveAdapter
 */
const adapterCache = new Map<string, HiveAdapter>();

// ============================================================================
// Process Exit Hook - Safety Net for Dirty Cells
// ============================================================================

/**
 * Track if exit hook is already registered (prevent duplicate registrations)
 */
let exitHookRegistered = false;

/**
 * Track if exit hook is currently running (prevent re-entry)
 */
let exitHookRunning = false;

/**
 * Register process.on('beforeExit') handler to flush dirty cells
 * This is a safety net - catches any dirty cells that weren't explicitly synced
 * 
 * Idempotent - safe to call multiple times (only registers once)
 */
function registerExitHook(): void {
  if (exitHookRegistered) {
    return; // Already registered
  }
  
  exitHookRegistered = true;
  
  process.on('beforeExit', async (code) => {
    // Prevent re-entry if already flushing
    if (exitHookRunning) {
      return;
    }
    
    exitHookRunning = true;
    
    try {
      // Flush all projects that have adapters (and potentially dirty cells)
      const flushPromises: Promise<void>[] = [];
      
      for (const [projectKey, adapter] of adapterCache.entries()) {
        const flushPromise = (async () => {
          try {
            ensureHiveDirectory(projectKey);
            const flushManager = new FlushManager({
              adapter,
              projectKey,
              outputPath: `${projectKey}/.hive/issues.jsonl`,
            });
            await flushManager.flush();
          } catch (error) {
            // Non-fatal - log and continue
            console.warn(
              `[hive exit hook] Failed to flush ${projectKey}:`,
              error instanceof Error ? error.message : String(error)
            );
          }
        })();
        
        flushPromises.push(flushPromise);
      }
      
      // Wait for all flushes to complete
      await Promise.all(flushPromises);
    } finally {
      exitHookRunning = false;
    }
  });
}

// Register exit hook immediately when module is imported
registerExitHook();

/**
 * Get or create a HiveAdapter instance for a project
 * Exported for testing - allows tests to verify state directly
 * 
 * On first initialization, checks for .beads/issues.jsonl and imports
 * historical beads if the database is empty.
 */
export async function getHiveAdapter(projectKey: string): Promise<HiveAdapter> {
  const cached = adapterCache.get(projectKey);
  if (cached) {
    // Self-healing: a caller may have closed the underlying database directly
    // (adapter.close() bypasses clearHiveAdapterCache / closeSwarmMailLibSQL).
    // Recreate rather than returning an adapter backed by a closed client.
    const cachedDb = await cached.getDatabase();
    if (!cachedDb.isClosed?.()) {
      return cached;
    }
    adapterCache.delete(projectKey);
  }

  const swarmMail = await getSwarmMailLibSQL(projectKey);
  const db = await swarmMail.getDatabase();
  const adapter = createHiveAdapter(db, projectKey);

  // Run migrations to ensure schema exists
  await adapter.runMigrations();

  // Auto-migrate from JSONL if database is empty and file exists
  await autoMigrateFromJSONL(adapter, projectKey);

  adapterCache.set(projectKey, adapter);
  return adapter;
}

// Legacy alias for backward compatibility
export const getBeadsAdapter = getHiveAdapter;

/**
 * Clear the hive adapter cache
 * 
 * Used in tests to ensure clean state between test runs.
 * Clears all cached adapters without closing them (caller should close first).
 */
export function clearHiveAdapterCache(): void {
  adapterCache.clear();
}

/**
 * Auto-migrate cells from .hive/issues.jsonl if:
 * 1. The JSONL file exists
 * 2. The database has no cells for this project
 * 
 * This enables seamless migration from the old bd CLI to the new PGLite-based system.
 */
async function autoMigrateFromJSONL(adapter: HiveAdapter, projectKey: string): Promise<void> {
  const jsonlPath = join(projectKey, ".hive", "issues.jsonl");
  
  // Check if JSONL file exists
  if (!existsSync(jsonlPath)) {
    return;
  }

  // Check if database already has cells
  const existingCells = await adapter.queryCells(projectKey, { limit: 1 });
  if (existingCells.length > 0) {
    return; // Already have cells, skip migration
  }

  // Read and import JSONL
  try {
    const jsonlContent = readFileSync(jsonlPath, "utf-8");
    const result = await importFromJSONL(adapter, projectKey, jsonlContent, {
      skipExisting: true, // Safety: don't overwrite if somehow cells exist
    });

    if (result.created > 0 || result.updated > 0) {
      // Use stderr to avoid polluting JSON output on stdout
      console.error(
        `[hive] Auto-migrated ${result.created} cells from ${jsonlPath} (${result.skipped} skipped, ${result.errors.length} errors)`
      );
    }

    if (result.errors.length > 0) {
      console.error(
        `[hive] Migration errors:`,
        result.errors.slice(0, 5).map((e) => `${e.cellId}: ${e.error}`)
      );
    }
  } catch (error) {
    // Non-fatal - log and continue
    console.error(
      `[hive] Failed to auto-migrate from ${jsonlPath}:`,
      error instanceof Error ? error.message : String(error)
    );
  }
}

/**
 * Format adapter cell for output (map field names)
 * Adapter uses: type, created_at/updated_at (timestamps)
 * Schema expects: issue_type, created_at/updated_at (ISO strings)
 */
export function formatCellForOutput(adapterCell: AdapterCell): Record<string, unknown> {
  return {
    id: adapterCell.id,
    title: adapterCell.title,
    description: adapterCell.description || "",
    status: adapterCell.status,
    priority: adapterCell.priority,
    issue_type: adapterCell.type, // Adapter: type → Schema: issue_type
    created_at: new Date(Number(adapterCell.created_at)).toISOString(),
    updated_at: new Date(Number(adapterCell.updated_at)).toISOString(),
    closed_at: adapterCell.closed_at
      ? new Date(Number(adapterCell.closed_at)).toISOString()
      : undefined,
    parent_id: adapterCell.parent_id || undefined,
    completion_operation_id:
      (adapterCell as { completion_operation_id?: string | null }).completion_operation_id ?? null,
    dependencies: [], // TODO: fetch from adapter if needed
    metadata: {},
  };
}
