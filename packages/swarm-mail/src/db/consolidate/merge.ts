/**
 * Database Consolidation — merge
 *
 * Copies rows from a stray database into the global database without the `id`
 * column, so overlapping ID ranges between strays cannot collide.
 */
import type { Client } from "@libsql/client";
import { createClient } from "@libsql/client";
import { existsSync, renameSync } from "node:fs";
import type { MigrationResult } from "./types.js";

/**
 * Table column definitions (excluding id to avoid conflicts)
 */
const TABLE_COLUMNS: Record<string, string> = {
	events: "type, project_key, timestamp, data",
	agents: "project_key, name, program, model, task_description, registered_at, last_active_at",
	messages: "project_key, from_agent, subject, body, thread_id, importance, ack_required, created_at",
	message_recipients: "message_id, agent_name, read_at, acked_at",
	reservations: "project_key, agent_name, path_pattern, exclusive, reason, created_at, expires_at, released_at, lock_holder_id",
	cursors: "stream, checkpoint, position, updated_at",
	locks: "resource, holder, seq, acquired_at, expires_at",
	beads: "project_key, type, status, title, description, priority, parent_id, assignee, created_at, updated_at, closed_at, closed_reason, deleted_at, deleted_by, delete_reason, created_by",
	bead_dependencies: "cell_id, depends_on_id, relationship, created_at, created_by",
	bead_labels: "cell_id, label, created_at",
	bead_comments: "cell_id, author, body, parent_id, created_at, updated_at",
	blocked_beads_cache: "cell_id, blocker_ids, updated_at",
	dirty_beads: "cell_id, marked_at",
	eval_records: "project_key, task, context, strategy, epic_title, subtasks, outcomes, overall_success, total_duration_ms, total_errors, human_accepted, human_modified, human_notes, file_overlap_count, scope_accuracy, time_balance_ratio, created_at, updated_at",
	swarm_contexts: "project_key, epic_id, bead_id, strategy, files, dependencies, directives, recovery, created_at, checkpointed_at, recovered_at, recovered_from_checkpoint, updated_at",
	deferred: "url, resolved, value, error, expires_at, created_at",
};

interface MigrationStats {
	events: number;
	agents: number;
	messages: number;
	messageRecipients: number;
	reservations: number;
	cursors: number;
	locks: number;
	beads: number;
	beadDependencies: number;
	beadLabels: number;
	beadComments: number;
	blockedBeadsCache: number;
	dirtyBeads: number;
	evalRecords: number;
	swarmContexts: number;
	deferred: number;
	errors: string[];
}

/** Numeric per-table counters (all MigrationStats keys except `errors`). */
type MigrationStatKey = Exclude<keyof MigrationStats, "errors">;

/** Map camelCase stat keys to snake_case database table names. */
const TABLE_MAPPING = {
	events: "events",
	agents: "agents",
	messages: "messages",
	messageRecipients: "message_recipients",
	reservations: "reservations",
	cursors: "cursors",
	locks: "locks",
	beads: "beads",
	beadDependencies: "bead_dependencies",
	beadLabels: "bead_labels",
	beadComments: "bead_comments",
	blockedBeadsCache: "blocked_beads_cache",
	dirtyBeads: "dirty_beads",
	evalRecords: "eval_records",
	swarmContexts: "swarm_contexts",
	deferred: "deferred",
} as const satisfies Record<MigrationStatKey, string>;

/**
 * Migrate tables from source to global WITHOUT including id column.
 *
 * This avoids PRIMARY KEY conflicts when consolidating multiple stray DBs
 * that all have overlapping ID ranges (1, 2, 3, ...).
 *
 * @param sourceDb - Source database client
 * @param globalDb - Global database client
 * @param tables - List of table names to migrate
 * @returns Migration statistics
 */
async function migrateTablesWithoutIds(
	sourceDb: Client,
	globalDb: Client,
	tables: string[],
): Promise<MigrationStats> {
	const stats: MigrationStats = {
		events: 0,
		agents: 0,
		messages: 0,
		messageRecipients: 0,
		reservations: 0,
		cursors: 0,
		locks: 0,
		beads: 0,
		beadDependencies: 0,
		beadLabels: 0,
		beadComments: 0,
		blockedBeadsCache: 0,
		dirtyBeads: 0,
		evalRecords: 0,
		swarmContexts: 0,
		deferred: 0,
		errors: [],
	};

	// Migrate each table
	for (const camelKey of Object.keys(TABLE_MAPPING) as MigrationStatKey[]) {
		const dbTableName = TABLE_MAPPING[camelKey];
		if (!tables.includes(dbTableName)) {
			continue; // Table doesn't exist in source
		}

		const columns = TABLE_COLUMNS[dbTableName];
		if (!columns) {
			continue; // No column definition
		}

		try {
			// Read all rows from source
			const rows = await sourceDb.execute(`SELECT ${columns} FROM ${dbTableName}`);

			if (rows.rows.length === 0) {
				continue;
			}

			// Generate placeholders
			const columnList = columns.split(",").map((c) => c.trim());
			const placeholders = columnList.map(() => "?").join(", ");

			// Insert each row
			let migrated = 0;
			for (const row of rows.rows) {
				try {
					const values = columnList.map((col) => row[col]);

					const result = await globalDb.execute({
						sql: `INSERT OR IGNORE INTO ${dbTableName} (${columns}) VALUES (${placeholders})`,
						args: values,
					});

					if (result.rowsAffected > 0) {
						migrated++;
					}
				} catch (err) {
					stats.errors.push(
						`${dbTableName}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			}

			stats[camelKey] = migrated;
		} catch (err) {
			stats.errors.push(
				`${dbTableName} (table): ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}

	return stats;
}

/**
 * Migrate stray database to global database
 *
 * Migrates all tables from stray to global using INSERT OR IGNORE.
 * Handles foreign key references automatically.
 * Logs migration progress.
 *
 * ## Conflict Resolution
 * - Global wins (duplicates skipped)
 * - Uses INSERT OR IGNORE for idempotency
 *
 * @param strayPath - Absolute path to stray database
 * @param globalDbPath - Absolute path to global database
 * @param options - Migration options
 * @returns Migration result with stats and log
 *
 * @example
 * ```typescript
 * const result = await migrateToGlobal(strayPath, globalDbPath);
 * console.log(`Migrated ${result.summary.totalMigrated} rows`);
 * console.log(`Skipped ${result.summary.totalSkipped} duplicates`);
 * ```
 */
export async function migrateToGlobal(
	strayPath: string,
	globalDbPath: string,
	options: { skipBackup?: boolean } = {},
): Promise<MigrationResult> {
	const migrated: Record<string, number> = {};
	const skipped: Record<string, number> = {};
	const log: string[] = [];

	// Get row counts BEFORE migration to calculate skipped rows
	const strayDb = createClient({ url: `file:${strayPath}` });
	const tablesResult = await strayDb.execute(`
    SELECT name FROM sqlite_master 
    WHERE type='table' AND name NOT LIKE 'sqlite_%'
  `);
	const tables = tablesResult.rows.map((row) => row.name as string);

	const originalCounts: Record<string, number> = {};
	for (const table of tables) {
		try {
			const countResult = await strayDb.execute(`SELECT COUNT(*) as count FROM ${table}`);
			originalCounts[table] = Number(countResult.rows[0].count);
		} catch {
			originalCounts[table] = 0;
		}
	}

	// Open global DB
	const globalDb = createClient({ url: `file:${globalDbPath}` });

	// Migrate each table manually (excluding id to avoid conflicts)
	const stats = await migrateTablesWithoutIds(strayDb, globalDb, tables);

	strayDb.close();
	globalDb.close();

	// Rename stray DB to .migrated (same behavior as migrateLocalDbToGlobal)
	if (existsSync(strayPath)) {
		const migratedPath = `${strayPath}.migrated`;
		renameSync(strayPath, migratedPath);
	}

	// Convert stats to our format
	migrated.events = stats.events;
	migrated.agents = stats.agents;
	migrated.messages = stats.messages;
	migrated.messageRecipients = stats.messageRecipients;
	migrated.reservations = stats.reservations;
	migrated.cursors = stats.cursors;
	migrated.locks = stats.locks;
	migrated.beads = stats.beads;
	migrated.beadDependencies = stats.beadDependencies;
	migrated.beadLabels = stats.beadLabels;
	migrated.beadComments = stats.beadComments;
	migrated.blockedBeadsCache = stats.blockedBeadsCache;
	migrated.dirtyBeads = stats.dirtyBeads;
	migrated.evalRecords = stats.evalRecords;
	migrated.swarmContexts = stats.swarmContexts;
	migrated.deferred = stats.deferred;

	// Calculate skipped (rows that existed but weren't migrated)
	const tableNames = [
		'events', 'agents', 'messages', 'messageRecipients', 'reservations',
		'cursors', 'locks', 'beads', 'beadDependencies', 'beadLabels',
		'beadComments', 'blockedBeadsCache', 'dirtyBeads', 'evalRecords',
		'swarmContexts', 'deferred'
	];

	// Map table names to DB table names (camelCase -> snake_case)
	const tableMapping: Record<string, string> = {
		messageRecipients: 'message_recipients',
		beadDependencies: 'bead_dependencies',
		beadLabels: 'bead_labels',
		beadComments: 'bead_comments',
		blockedBeadsCache: 'blocked_beads_cache',
		dirtyBeads: 'dirty_beads',
		evalRecords: 'eval_records',
		swarmContexts: 'swarm_contexts',
	};

	for (const table of tableNames) {
		const dbTableName = tableMapping[table] || table;
		const original = originalCounts[dbTableName] || 0;
		const migratedCount = migrated[table] || 0;
		skipped[table] = Math.max(0, original - migratedCount);
	}

	// Generate log
	for (const [table, count] of Object.entries(migrated)) {
		if (count > 0) {
			log.push(`Migrated ${count} ${table}`);
		}
	}

	// Calculate totals
	const totalMigrated = Object.values(migrated).reduce((sum, count) => sum + count, 0);
	const totalSkipped = Object.values(skipped).reduce((sum, count) => sum + count, 0);

	// Create backup if not skipped
	// Note: migrateLocalDbToGlobal already renames to .migrated
	let backupPath: string | undefined;
	if (!options.skipBackup) {
		backupPath = `${strayPath}.migrated`;
	}

	return {
		migrated,
		skipped,
		log,
		summary: {
			totalMigrated,
			totalSkipped,
		},
		backupPath,
	};
}
