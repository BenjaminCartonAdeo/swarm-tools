/**
 * Schema and statistics operations of the HiveAdapter.
 *
 * @module beads/adapter/schema
 */

import type { DatabaseAdapter } from "../../types/database.js";
import type { HiveAdapter } from "../../types/hive-adapter.js";

/** Methods provided by this module. */
export type SchemaOperations = Pick<
  HiveAdapter,
  "runMigrations" | "getCellsStats" | "rebuildBlockedCache"
>;

/** Build the schema/statistics slice of the HiveAdapter. */
export function schemaOperations(db: DatabaseAdapter, projectKey: string): SchemaOperations {
  return {
    // ============================================================================
    // Schema Operations
    // ============================================================================

    async runMigrations(projectPath?) {
      // Detect database dialect by checking for SQLite/LibSQL-specific features
      // LibSQL and SQLite use sqlite_master, PostgreSQL uses information_schema
      let isLibSQL = false;
      try {
        await db.query("SELECT name FROM sqlite_master LIMIT 1");
        isLibSQL = true;
      } catch {
        isLibSQL = false;
      }

      // Ensure schema_version table exists (idempotent)
      if (isLibSQL) {
        await db.exec(`
          CREATE TABLE IF NOT EXISTS schema_version (
            version INTEGER PRIMARY KEY,
            applied_at INTEGER NOT NULL,
            description TEXT
          )
        `);
      } else {
        await db.exec(`
          CREATE TABLE IF NOT EXISTS schema_version (
            version INTEGER PRIMARY KEY,
            applied_at BIGINT NOT NULL,
            description TEXT
          )
        `);
      }

      // Import the correct migration set based on dialect
      const { hiveMigrations, hiveMigrationsLibSQL } = await import("../migrations.js");
      const migrations = isLibSQL ? hiveMigrationsLibSQL : hiveMigrations;

      // Get current schema version
      const versionResult = await db.query<{ version: number }>(
        "SELECT MAX(version) as version FROM schema_version"
      );
      const currentVersion = versionResult.rows[0]?.version ?? 0;

      // Apply pending migrations
      for (const migration of migrations) {
        if (migration.version > currentVersion) {
          // libSQL's executeMultiple handles transactions internally,
          // so we don't wrap in BEGIN/COMMIT for libSQL
          if (isLibSQL) {
            await db.exec(migration.up);
            await db.query(
              `INSERT INTO schema_version (version, applied_at, description) VALUES (?, ?, ?)
               ON CONFLICT (version) DO NOTHING`,
              [migration.version, Date.now(), migration.description],
            );
          } else {
            // PGLite needs explicit transaction
            await db.exec("BEGIN");
            try {
              await db.exec(migration.up);
              await db.query(
                `INSERT INTO schema_version (version, applied_at, description) VALUES ($1, $2, $3)
                 ON CONFLICT (version) DO NOTHING`,
                [migration.version, Date.now(), migration.description],
              );
              await db.exec("COMMIT");
            } catch (error) {
              await db.exec("ROLLBACK");
              throw error;
            }
          }
        }
      }

      // Force checkpoint after migrations to prevent WAL bloat
      // Critical for embedded PGLite - prevents 930 WAL file accumulation
      if (db.checkpoint) {
        await db.checkpoint();
      }
    },

    async getCellsStats(projectPath?) {
      const [totalResult, openResult, inProgressResult, blockedResult, closedResult] = await Promise.all([
        db.query<{ count: string }>("SELECT COUNT(*) as count FROM beads WHERE project_key = $1", [projectKey]),
        db.query<{ count: string }>("SELECT COUNT(*) as count FROM beads WHERE project_key = $1 AND status = 'open'", [projectKey]),
        db.query<{ count: string }>("SELECT COUNT(*) as count FROM beads WHERE project_key = $1 AND status = 'in_progress'", [projectKey]),
        db.query<{ count: string }>("SELECT COUNT(*) as count FROM beads WHERE project_key = $1 AND status = 'blocked'", [projectKey]),
        db.query<{ count: string }>("SELECT COUNT(*) as count FROM beads WHERE project_key = $1 AND status = 'closed'", [projectKey]),
      ]);

      const byTypeResult = await db.query<{ type: string; count: string }>(
        "SELECT type, COUNT(*) as count FROM beads WHERE project_key = $1 GROUP BY type",
        [projectKey],
      );

      const by_type: Record<string, number> = {};
      for (const row of byTypeResult.rows) {
        by_type[row.type] = parseInt(row.count);
      }

      return {
        total_cells: parseInt(totalResult.rows[0]?.count || "0"),
        open: parseInt(openResult.rows[0]?.count || "0"),
        in_progress: parseInt(inProgressResult.rows[0]?.count || "0"),
        blocked: parseInt(blockedResult.rows[0]?.count || "0"),
        closed: parseInt(closedResult.rows[0]?.count || "0"),
        by_type,
      };
    },

    async rebuildBlockedCache(projectKeyParam, projectPath?) {
      // Rebuild cache for all beads in project (import at runtime)
      const { rebuildAllBlockedCaches } = await import("../dependencies.js");
      await rebuildAllBlockedCaches(db, projectKeyParam);
    },
  };
}
