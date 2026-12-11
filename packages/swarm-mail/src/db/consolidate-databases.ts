/**
 * Database Consolidation Module
 *
 * Detects stray databases across a project and migrates them to the global database.
 *
 * ## Stray Locations
 * - .opencode/swarm.db (project root)
 * - .hive/swarm-mail.db (legacy hive)
 * - packages/*\/.opencode/swarm.db (nested packages)
 *
 * ## Conflict Resolution
 * - Global wins (INSERT OR IGNORE skips duplicates)
 * - Foreign key references handled automatically
 * - Schema version detection (modern vs legacy)
 *
 * ## Usage
 * ```typescript
 * // Detect strays
 * const strays = await detectStrayDatabases("/path/to/project");
 *
 * // Analyze a stray
 * const analysis = await analyzeStrayDatabase(strayPath, globalDbPath);
 *
 * // Migrate to global
 * const result = await migrateToGlobal(strayPath, globalDbPath);
 *
 * // Full consolidation
 * const report = await consolidateDatabases("/path/to/project", globalDbPath, { yes: true });
 * ```
 *
 * This file is a barrel: the implementation lives in `./consolidate/`, split
 * by phase (types, discovery, analysis, merge, orchestration). Every symbol
 * that was exported here stays exported.
 *
 * @module db/consolidate-databases
 */

// Types
export type {
	StrayLocation,
	SchemaVersion,
	MigrationAction,
	StrayDatabase,
	DatabaseAnalysis,
	MigrationResult,
	ConsolidationOptions,
	ConsolidationReport,
} from "./consolidate/types.js";

// Discovery
export { detectStrayDatabases } from "./consolidate/discovery.js";

// Analysis
export { analyzeStrayDatabase } from "./consolidate/analysis.js";

// Merge
export { migrateToGlobal } from "./consolidate/merge.js";

// Orchestration
export { consolidateDatabases } from "./consolidate/orchestration.js";
