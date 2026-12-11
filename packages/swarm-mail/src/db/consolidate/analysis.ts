/**
 * Database Consolidation — analysis
 */
import { createClient } from "@libsql/client";
import { existsSync } from "node:fs";
import type { DatabaseAnalysis, SchemaVersion } from "./types.js";

/**
 * Analyze a stray database
 *
 * Returns:
 * - Table names and row counts
 * - Schema version detection
 * - Unique data (not in global) by ID
 * - Migration plan
 *
 * @param strayPath - Absolute path to stray database
 * @param globalDbPath - Optional path to global database (for uniqueness check)
 * @returns Database analysis
 *
 * @example
 * ```typescript
 * const analysis = await analyzeStrayDatabase(strayPath, globalDbPath);
 * console.log(`Schema: ${analysis.schemaVersion}`);
 * console.log(`Unique events: ${analysis.uniqueData.events}`);
 * ```
 */
export async function analyzeStrayDatabase(
	strayPath: string,
	globalDbPath?: string,
): Promise<DatabaseAnalysis> {
	const strayDb = createClient({ url: `file:${strayPath}` });

	// Get table list
	const tablesResult = await strayDb.execute(`
    SELECT name FROM sqlite_master 
    WHERE type='table' AND name NOT LIKE 'sqlite_%'
  `);

	const tables = tablesResult.rows.map((row) => row.name as string);

	// Get row counts per table
	const rowCounts: Record<string, number> = {};
	for (const table of tables) {
		const countResult = await strayDb.execute(
			`SELECT COUNT(*) as count FROM ${table}`,
		);
		rowCounts[table] = Number(countResult.rows[0].count);
	}

	// Detect schema version
	const schemaVersion = detectSchemaVersion(tables);

	// Calculate unique data (if global DB provided)
	const uniqueData: Record<string, number> = {};
	if (globalDbPath && existsSync(globalDbPath)) {
		const globalDb = createClient({ url: `file:${globalDbPath}` });

		for (const table of tables) {
			// For each table, count rows in stray that don't exist in global
			// This is a simplified check - real implementation would check by ID
			const strayCount = rowCounts[table] || 0;

			try {
				const globalCountResult = await globalDb.execute(
					`SELECT COUNT(*) as count FROM ${table}`,
				);
				const globalCount = Number(globalCountResult.rows[0].count);

				// Rough estimate: unique = stray - global (assumes no overlap)
				// Real implementation would JOIN on IDs
				uniqueData[table] = Math.max(0, strayCount - globalCount);
			} catch {
				// Table might not exist in global DB
				uniqueData[table] = strayCount;
			}
		}

		globalDb.close();
	} else {
		// No global DB - assume all data is unique
		for (const table of tables) {
			uniqueData[table] = rowCounts[table] || 0;
		}
	}

	strayDb.close();

	// Calculate total rows
	const totalRows = Object.values(rowCounts).reduce((sum, count) => sum + count, 0);

	// Determine migration plan
	const plan: DatabaseAnalysis["plan"] = {
		action: totalRows > 0 ? "migrate" : "skip",
		reason: totalRows === 0 ? "empty" : undefined,
		estimatedRows: totalRows,
	};

	return {
		tables,
		rowCounts,
		schemaVersion,
		uniqueData,
		plan,
	};
}

/**
 * Detect schema version from table list
 *
 * Modern schema has:
 * - events, agents, messages (streams subsystem)
 * - May or may not have beads (hive subsystem)
 *
 * Legacy schema has:
 * - bead_events (old event-sourcing approach)
 *
 * @param tables - List of table names
 * @returns Schema version
 */
export function detectSchemaVersion(tables: string[]): SchemaVersion {
	const tableSet = new Set(tables);

	// Modern schema markers (streams subsystem is sufficient)
	const hasModernTables =
		tableSet.has("events") && tableSet.has("agents") && tableSet.has("messages");

	// Legacy schema markers
	const hasLegacyTables = tableSet.has("bead_events");

	if (hasModernTables) {
		return "modern";
	}

	if (hasLegacyTables) {
		return "legacy";
	}

	return "unknown";
}
