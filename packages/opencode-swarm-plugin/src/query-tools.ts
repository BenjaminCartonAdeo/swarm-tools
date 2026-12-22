/**
 * GREEN PHASE: SQL Query Tools Implementation
 * 
 * Provides:
 * - 13 preset queries for observability insights (10 base + 3 decision trace)
 * - Custom SQL execution with timing
 * - 3 output formats: Table (box-drawing), CSV, JSON
 */

import type { DatabaseAdapter } from "swarm-mail";
import { createLibSQLAdapter, getGlobalDbPath } from "swarm-mail";
import type { ReplayEvent } from "./replay-tools.js";

// ============================================================================
// TYPES
// ============================================================================

export type PresetQueryName =
	| "failed_decompositions"
	| "duration_by_strategy"
	| "file_conflicts"
	| "worker_success_rate"
	| "review_rejections"
	| "blocked_tasks"
	| "agent_activity"
	| "event_frequency"
	| "error_patterns"
	| "compaction_stats"
	| "decision_quality"
	| "strategy_success_rates"
	| "decisions_by_pattern"
	| "swarmx_ledger"
	| "swarmx_attempt"
	| "swarmx_correlation"
	| "swarmx_metrics";

export interface QueryResult {
	columns: string[];
	rows: Record<string, unknown>[];
	rowCount: number;
	executionTimeMs: number;
}

// ============================================================================
// PRESET QUERIES
// ============================================================================

export const presetQueries: Record<PresetQueryName, string> = {
	failed_decompositions: `
		SELECT 
			json_extract(data, '$.strategy') as strategy,
			json_extract(data, '$.error') as error,
			COUNT(*) as count
		FROM events
		WHERE type = 'decomposition_failed'
		GROUP BY strategy, error
		ORDER BY count DESC
	`,

	duration_by_strategy: `
		SELECT 
			json_extract(data, '$.strategy') as strategy,
			AVG(CAST(json_extract(data, '$.durationMs') AS REAL)) as avg_duration_ms,
			COUNT(*) as count
		FROM events
		WHERE type = 'subtask_outcome'
		GROUP BY strategy
		ORDER BY avg_duration_ms DESC
	`,

	file_conflicts: `
		SELECT 
			json_extract(value, '$') as file_path,
			COUNT(*) as reservation_count,
			GROUP_CONCAT(DISTINCT json_extract(data, '$.agent_name')) as agents
		FROM events,
			json_each(json_extract(data, '$.paths'))
		WHERE type = 'reservation_created'
		GROUP BY file_path
		HAVING COUNT(*) > 1
		ORDER BY reservation_count DESC
	`,

	worker_success_rate: `
		SELECT 
			json_extract(data, '$.agent_name') as agent_name,
			COUNT(*) as total,
			SUM(CAST(json_extract(data, '$.success') AS INTEGER)) as successes,
			CAST(SUM(CAST(json_extract(data, '$.success') AS INTEGER)) AS REAL) / COUNT(*) * 100 as success_rate
		FROM events
		WHERE type = 'subtask_outcome'
		GROUP BY agent_name
		ORDER BY success_rate DESC
	`,

	review_rejections: `
		SELECT 
			json_extract(data, '$.bead_id') as bead_id,
			json_extract(data, '$.agent_name') as agent_name,
			json_extract(data, '$.issues') as issues,
			timestamp
		FROM events
		WHERE type = 'review_feedback'
			AND json_extract(data, '$.status') = 'needs_changes'
		ORDER BY timestamp DESC
	`,

	blocked_tasks: `
		SELECT 
			json_extract(data, '$.bead_id') as bead_id,
			json_extract(data, '$.agent_name') as agent_name,
			json_extract(data, '$.epic_id') as epic_id,
			json_extract(data, '$.status') as status,
			timestamp
		FROM events
		WHERE json_extract(data, '$.status') = 'blocked'
		ORDER BY timestamp DESC
	`,

	agent_activity: `
		SELECT 
			json_extract(data, '$.agent_name') as agent_name,
			COUNT(*) as event_count,
			COUNT(DISTINCT type) as unique_event_types,
			MIN(timestamp) as first_seen,
			MAX(timestamp) as last_seen
		FROM events
		WHERE json_extract(data, '$.agent_name') IS NOT NULL
		GROUP BY agent_name
		ORDER BY event_count DESC
	`,

	event_frequency: `
		SELECT 
			strftime('%Y-%m-%d %H:00:00', datetime(timestamp / 1000, 'unixepoch')) as hour,
			type,
			COUNT(*) as count
		FROM events
		GROUP BY hour, type
		ORDER BY hour DESC, count DESC
	`,

	error_patterns: `
		SELECT 
			json_extract(data, '$.error') as error_message,
			type as event_type,
			COUNT(*) as occurrences,
			GROUP_CONCAT(DISTINCT json_extract(data, '$.agent_name')) as affected_agents
		FROM events
		WHERE json_extract(data, '$.error') IS NOT NULL
		GROUP BY error_message, event_type
		ORDER BY occurrences DESC
	`,

	compaction_stats: `
		SELECT 
			AVG(CAST(json_extract(data, '$.beforeSize') AS REAL)) as avg_before_size,
			AVG(CAST(json_extract(data, '$.afterSize') AS REAL)) as avg_after_size,
			AVG(CAST(json_extract(data, '$.ratio') AS REAL)) as avg_compression_ratio,
			COUNT(*) as compaction_count
		FROM events
		WHERE type = 'compaction'
	`,

	decision_quality: `
		SELECT 
			dt.id,
			dt.decision_type,
			dt.agent_name,
			json_extract(dt.decision, '$.strategy') as strategy,
			dt.quality_score,
			dt.rationale
		FROM decision_traces dt
		WHERE dt.quality_score IS NOT NULL
		ORDER BY dt.timestamp DESC
		LIMIT 20
	`,

	strategy_success_rates: `
		SELECT 
			json_extract(decision, '$.strategy') as strategy,
			COUNT(*) as total_decisions,
			SUM(CASE WHEN quality_score >= 0.5 THEN 1 ELSE 0 END) as successful,
			SUM(CASE WHEN quality_score < 0.5 THEN 1 ELSE 0 END) as failed,
			ROUND(AVG(quality_score), 2) as avg_quality,
			ROUND(SUM(CASE WHEN quality_score >= 0.5 THEN 1.0 ELSE 0.0 END) / COUNT(*), 2) as success_rate
		FROM decision_traces
		WHERE decision_type = 'strategy_selection'
		AND quality_score IS NOT NULL
		GROUP BY strategy
		ORDER BY total_decisions DESC
	`,

	decisions_by_pattern: `
		SELECT 
			el.target_entity_id as memory_id,
			COUNT(*) as times_cited,
			GROUP_CONCAT(DISTINCT dt.agent_name) as agents,
			GROUP_CONCAT(DISTINCT json_extract(dt.decision, '$.strategy')) as strategies
		FROM entity_links el
		JOIN decision_traces dt ON el.source_decision_id = dt.id
		WHERE el.target_entity_type = 'memory'
		AND el.link_type = 'cites_precedent'
		GROUP BY el.target_entity_id
		ORDER BY times_cited DESC
		LIMIT 20
	`,

	// ---------------------------------------------------------------------
	// P6: swarmx_events ledger presets (mission / attempt / dispatch token)
	// ---------------------------------------------------------------------

	swarmx_ledger: `
		SELECT
			datetime(e.at / 1000, 'unixepoch') as at_iso,
			e.mission_pk,
			e.unit_id,
			u.attempt_no,
			e.cell_id,
			e.type,
			e.code,
			e.actor,
			e.correlation_id,
			json_extract(e.payload_json, '$.from') as from_state,
			json_extract(e.payload_json, '$.to') as to_state
		FROM swarmx_events e
		LEFT JOIN swarmx_work_units u ON u.id = e.unit_id
		ORDER BY e.mission_pk, e.at, e.event_id
	`,

	swarmx_attempt: `
		SELECT
			e.unit_id,
			u.attempt_no,
			e.correlation_id,
			datetime(e.at / 1000, 'unixepoch') as at_iso,
			e.code,
			e.actor,
			json_extract(e.payload_json, '$.from') as from_state,
			json_extract(e.payload_json, '$.to') as to_state,
			json_extract(e.payload_json, '$.reason') as reason
		FROM swarmx_events e
		JOIN swarmx_work_units u ON u.id = e.unit_id
		ORDER BY e.unit_id, u.attempt_no, e.at
	`,

	swarmx_correlation: `
		SELECT
			e.correlation_id,
			e.mission_pk,
			e.unit_id,
			u.attempt_no,
			datetime(e.at / 1000, 'unixepoch') as at_iso,
			e.type,
			e.code,
			e.actor
		FROM swarmx_events e
		LEFT JOIN swarmx_work_units u ON u.id = e.unit_id
		WHERE e.correlation_id IS NOT NULL
		ORDER BY e.correlation_id, e.at
	`,

	swarmx_metrics: `
		WITH review AS (
			SELECT
				unit_id,
				MIN(CASE WHEN code = 'review_started' THEN at END) as started_at,
				MIN(CASE WHEN code IN ('review_approved', 'review_changes_requested', 'review_rejected') THEN at END) as decided_at
			FROM swarmx_events
			WHERE code LIKE 'review_%'
			GROUP BY unit_id
		),
		latency AS (
			SELECT
				u.mission_pk,
				AVG(r.decided_at - r.started_at) as avg_review_latency_ms
			FROM review r
			JOIN swarmx_work_units u ON u.id = r.unit_id
			WHERE r.started_at IS NOT NULL AND r.decided_at IS NOT NULL
			GROUP BY u.mission_pk
		)
		SELECT
			e.mission_pk,
			COUNT(DISTINCT e.unit_id) as units,
			COUNT(*) as events,
			SUM(CASE WHEN e.code IN ('unit_cancelled', 'unit_abandoned', 'unit_revoked') THEN 1 ELSE 0 END) as cancellations,
			SUM(CASE WHEN e.code = 'lease_expired' THEN 1 ELSE 0 END) as orphan_reaps,
			MIN(CASE WHEN e.code = 'worker_bound' THEN e.at END) - MIN(e.at) as time_to_first_dispatch_ms,
			CAST(l.avg_review_latency_ms AS INTEGER) as avg_review_latency_ms
		FROM swarmx_events e
		LEFT JOIN latency l ON l.mission_pk = e.mission_pk
		GROUP BY e.mission_pk
		ORDER BY events DESC
	`,
};

// ============================================================================
// DATABASE HELPERS
// ============================================================================

/**
 * Get database path from project path.
 * Uses global database (~/.config/swarm-tools/swarm.db)
 */
export function getDbPath(): string {
	return getGlobalDbPath();
}

/**
 * Create database adapter for queries.
 * Uses global database regardless of project path.
 */
async function createDbAdapter(): Promise<DatabaseAdapter> {
	const dbPath = getDbPath();
	return createLibSQLAdapter({ url: `file:${dbPath}` });
}

// ============================================================================
// QUERY EXECUTION
// ============================================================================

/**
 * Execute custom SQL against the events table (low-level).
 * 
 * @param db - DatabaseAdapter instance
 * @param sql - SQL query string
 * @param params - Optional parameterized query values
 * @returns QueryResult with rows, columns, timing
 */
export async function executeQuery(
	db: DatabaseAdapter,
	sql: string,
	params?: unknown[],
): Promise<QueryResult> {
	const startTime = performance.now();
	
	const result = await db.query<Record<string, unknown>>(sql, params);
	
	const endTime = performance.now();
	const executionTimeMs = endTime - startTime;

	// Extract column names from first row
	const columns = result.rows.length > 0 ? Object.keys(result.rows[0]) : [];

	return {
		columns,
		rows: result.rows,
		rowCount: result.rows.length,
		executionTimeMs,
	};
}

/**
 * Execute a preset query by name (low-level, requires DatabaseAdapter).
 * 
 * @param db - DatabaseAdapter instance
 * @param presetName - Name of the preset query
 * @returns QueryResult with rows, columns, timing
 */
export async function executePresetQuery(
	db: DatabaseAdapter,
	presetName: string,
): Promise<QueryResult> {
	if (!(presetName in presetQueries)) {
		throw new Error(
			`Unknown preset: ${presetName}. Available presets: ${Object.keys(presetQueries).join(", ")}`
		);
	}
	
	const sql = presetQueries[presetName as PresetQueryName];
	return executeQuery(db, sql);
}

/**
 * Execute custom SQL query (CLI wrapper).
 * Creates database adapter automatically.
 *
 * @param projectPath - Project path (unused, queries global database)
 * @param sql - SQL query string
 * @returns QueryResult for CLI formatting
 */
export async function executeQueryCLI(
	projectPath: string,
	sql: string,
): Promise<QueryResult> {
	const db = await createDbAdapter();
	return executeQuery(db, sql);
}

/**
 * Execute a preset query by name (CLI wrapper).
 * Creates database adapter automatically.
 *
 * @param projectPath - Project path (unused, queries global database)
 * @param presetName - Name of the preset query
 * @returns QueryResult for CLI formatting
 */
export async function executePreset(
	projectPath: string,
	presetName: string,
): Promise<QueryResult> {
	const db = await createDbAdapter();
	return executePresetQuery(db, presetName);
}

// ============================================================================
// P6: swarmx_events ledger replay
// ============================================================================

/** Correlation dimensions of a ledger replay (plan §3.6). */
export interface SwarmxLedgerFilter {
	/** Mission key (`swarmx_events.mission_pk`). */
	mission?: string;
	/** Attempt number of the WorkUnit. */
	attempt?: number;
	/** Dispatch token (`swarmx_events.correlation_id`, the WorkUnit call id). */
	correlation?: string;
	/** Restrict to one WorkUnit. */
	unit?: string;
	/** Lower time bound (inclusive). */
	since?: Date;
	/** Upper time bound (inclusive). */
	until?: Date;
}

/**
 * Reads the `swarmx_events` ledger as replay events.
 *
 * Every ledger row becomes exactly one replay event, correlated by mission,
 * attempt and dispatch token; `delta_ms` is the gap to the previous row so the
 * replay reconstructs the observed mission timeline.
 */
export async function readSwarmxLedgerFromDb(
	db: DatabaseAdapter,
	filter: SwarmxLedgerFilter = {},
): Promise<ReplayEvent[]> {
	const where: string[] = [];
	const params: unknown[] = [];
	if (filter.mission !== undefined) {
		where.push("e.mission_pk = ?");
		params.push(filter.mission);
	}
	if (filter.correlation !== undefined) {
		where.push("e.correlation_id = ?");
		params.push(filter.correlation);
	}
	if (filter.unit !== undefined) {
		where.push("e.unit_id = ?");
		params.push(filter.unit);
	}
	if (filter.attempt !== undefined) {
		where.push("u.attempt_no = ?");
		params.push(filter.attempt);
	}
	if (filter.since !== undefined) {
		where.push("e.at >= ?");
		params.push(filter.since.getTime());
	}
	if (filter.until !== undefined) {
		where.push("e.at <= ?");
		params.push(filter.until.getTime());
	}
	const result = await db.query<{
		event_id: string;
		mission_pk: string;
		unit_id: string | null;
		cell_id: string | null;
		type: string;
		code: string | null;
		actor: string | null;
		payload_json: string | null;
		at: number;
		correlation_id: string | null;
		attempt_no: number | null;
	}>(
		`SELECT e.event_id, e.mission_pk, e.unit_id, e.cell_id, e.type, e.code, e.actor,
		        e.payload_json, e.at, e.correlation_id, u.attempt_no
		   FROM swarmx_events e
		   LEFT JOIN swarmx_work_units u ON u.id = e.unit_id
		  ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
		  ORDER BY e.at, e.event_id`,
		params,
	);
	let previousAt: number | undefined;
	return result.rows.map((row) => {
		let payload: Record<string, unknown> = {};
		try {
			const parsed: unknown = row.payload_json === null ? {} : JSON.parse(row.payload_json);
			if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
				payload = parsed as Record<string, unknown>;
			}
		} catch {
			payload = {};
		}
		const delta = previousAt === undefined ? 0 : row.at - previousAt;
		previousAt = row.at;
		return {
			session_id: typeof payload.session_id === "string" ? payload.session_id : "",
			epic_id: row.cell_id ?? "",
			timestamp: new Date(row.at).toISOString(),
			event_type: row.type === "session_violation" ? "VIOLATION" : "DECISION",
			decision_type: row.code ?? row.type,
			payload: {
				...payload,
				ledger: {
					event_id: row.event_id,
					mission_pk: row.mission_pk,
					unit_id: row.unit_id,
					attempt_no: row.attempt_no,
					correlation_id: row.correlation_id,
					code: row.code,
					actor: row.actor,
				},
			},
			delta_ms: delta,
		};
	});
}

/**
 * CLI wrapper around {@link readSwarmxLedgerFromDb} on the global database.
 */
export async function readSwarmxLedger(filter: SwarmxLedgerFilter = {}): Promise<ReplayEvent[]> {
	const db = await createDbAdapter();
	return readSwarmxLedgerFromDb(db, filter);
}

// ============================================================================
// OUTPUT FORMATTERS
// ============================================================================

/**
 * Format query result as aligned table with box-drawing characters.
 * 
 * Example output:
 * ┌──────────┬───────┐
 * │ name     │ count │
 * ├──────────┼───────┤
 * │ AgentA   │     5 │
 * │ AgentB   │     3 │
 * └──────────┴───────┘
 * 2 rows (12.5ms)
 */
export function formatAsTable(result: QueryResult): string {
	const { rows, columns, rowCount, executionTimeMs } = result;

	// Handle empty result set
	if (rows.length === 0) {
		const header = columns.join(" │ ");
		const width = Math.max(header.length + 4, 20);
		const footer = `0 rows`;
		return [
			`┌${"─".repeat(width - 2)}┐`,
			`│ ${header.padEnd(width - 4)} │`,
			`└${"─".repeat(width - 2)}┘`,
			footer.padEnd(width),
		].join("\n");
	}

	// Calculate column widths
	const widths: number[] = columns.map((col, idx) => {
		const colWidth = col.length;
		const maxDataWidth = Math.max(
			...rows.map((row) => {
				const val = row[col];
				return String(val ?? "NULL").length;
			}),
		);
		return Math.max(colWidth, maxDataWidth);
	});

	// Build rows
	const lines: string[] = [];

	// Top border
	const topBorder = `┌${widths.map((w) => "─".repeat(w + 2)).join("┬")}┐`;
	lines.push(topBorder);

	// Header
	const headerCells = columns.map((col, idx) => 
		` ${col.padEnd(widths[idx])} `
	);
	lines.push(`│${headerCells.join("│")}│`);

	// Separator
	lines.push(
		`├${widths.map((w) => "─".repeat(w + 2)).join("┼")}┤`,
	);

	// Data rows
	for (const row of rows) {
		const cells = columns.map((col, idx) => {
			const val = row[col];
			const str = val === null || val === undefined ? "NULL" : String(val);
			return ` ${str.padEnd(widths[idx])} `;
		});
		lines.push(`│${cells.join("│")}│`);
	}

	// Bottom border
	const bottomBorder = `└${widths.map((w) => "─".repeat(w + 2)).join("┴")}┘`;
	lines.push(bottomBorder);

	// Footer with execution time
	const footer = `${rowCount} rows (${executionTimeMs.toFixed(1)}ms)`;
	const tableWidth = topBorder.length;
	lines.push(footer.padEnd(tableWidth));

	return lines.join("\n");
}

/**
 * Format query result as CSV with proper escaping.
 * 
 * Escapes:
 * - Commas → wrap in quotes
 * - Quotes → double them
 * - Newlines → wrap in quotes
 */
export function formatAsCSV(result: QueryResult): string {
	const { rows, columns } = result;

	const lines: string[] = [];

	// Header
	lines.push(columns.join(","));

	// Data rows
	for (const row of rows) {
		const cells = columns.map((col) => {
			const val = row[col];
			const str = val === null || val === undefined ? "" : String(val);

			// Check if escaping needed
			if (str.includes(",") || str.includes('"') || str.includes("\n")) {
				// Escape quotes by doubling them
				const escaped = str.replace(/"/g, '""');
				return `"${escaped}"`;
			}

			return str;
		});
		lines.push(cells.join(","));
	}

	return lines.join("\n");
}

/**
 * Format query result as pretty-printed JSON array.
 * 
 * Example:
 * [
 *   { "name": "AgentA", "count": 5 },
 *   { "name": "AgentB", "count": 3 }
 * ]
 */
export function formatAsJSON(result: QueryResult): string {
	return JSON.stringify(result.rows, null, 2);
}
