/**
 * Database Consolidation — shared types
 */

/**
 * Stray database location type
 */
export type StrayLocation = "project-root" | "legacy-hive" | "nested-package";

/**
 * Schema version detection
 */
export type SchemaVersion = "modern" | "legacy" | "unknown";

/**
 * Migration action
 */
export type MigrationAction = "migrate" | "skip";

/**
 * Detected stray database
 */
export interface StrayDatabase {
	/** Absolute path to database file */
	path: string;
	/** Location type */
	location: StrayLocation;
}

/**
 * Database analysis result
 */
export interface DatabaseAnalysis {
	/** List of table names */
	tables: string[];
	/** Row counts per table */
	rowCounts: Record<string, number>;
	/** Schema version */
	schemaVersion: SchemaVersion;
	/** Unique data counts (not in global) */
	uniqueData: Record<string, number>;
	/** Migration plan */
	plan: {
		action: MigrationAction;
		reason?: string;
		estimatedRows: number;
	};
}

/**
 * Migration result for a single database
 */
export interface MigrationResult {
	/** Number of rows migrated per table */
	migrated: Record<string, number>;
	/** Number of rows skipped per table */
	skipped: Record<string, number>;
	/** Migration log messages */
	log: string[];
	/** Summary totals */
	summary: {
		totalMigrated: number;
		totalSkipped: number;
	};
	/** Backup path (if created) */
	backupPath?: string;
}

/**
 * Consolidation options
 */
export interface ConsolidationOptions {
	/** Skip confirmation prompt (JFDI mode) */
	yes?: boolean;
	/** Interactive mode (show findings, prompt) */
	interactive?: boolean;
	/** Skip backup creation */
	skipBackup?: boolean;
}

/**
 * Full consolidation report
 */
export interface ConsolidationReport {
	/** Number of strays found */
	straysFound: number;
	/** Number of strays migrated */
	straysMigrated: number;
	/** Total rows migrated across all strays */
	totalRowsMigrated: number;
	/** Per-database migration results */
	migrations: Array<{
		path: string;
		location: StrayLocation;
		result: MigrationResult;
	}>;
	/** Errors encountered */
	errors: string[];
}
