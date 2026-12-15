/**
 * Swarm Insights — agent/coordination queries
 *
 * Failure patterns, coordinator violations and compaction analytics.
 */
import type { SwarmMailAdapter } from "swarm-mail";
import type {
  PatternInsight,
  ViolationAnalytics,
  CompactionAnalytics,
  CompactionPromptPreview,
} from "./types.js";
// ============================================================================
// Pattern Insights
// ============================================================================

/**
 * Get common failure patterns and anti-patterns.
 *
 * Analyzes event store for recurring failure patterns and
 * queries the anti-pattern registry.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @returns Promise resolving to array of pattern insights with frequency and recommendations
 *
 * @example
 * ```typescript
 * const patterns = await getPatternInsights(swarmMail);
 * // Returns: [
 * //   { pattern: "type_error", frequency: 5, recommendation: "Add explicit type annotations and null checks" },
 * //   { pattern: "timeout", frequency: 3, recommendation: "Consider breaking into smaller tasks" }
 * // ]
 * ```
 */
export async function getPatternInsights(
	swarmMail: SwarmMailAdapter,
): Promise<PatternInsight[]> {
	const db = await swarmMail.getDatabase();
	const patterns: PatternInsight[] = [];

	// Query for common error patterns
	const query = `
		SELECT 
			json_extract(data, '$.error_type') as error_type,
			COUNT(*) as frequency
		FROM events
		WHERE type = 'subtask_outcome'
		AND json_extract(data, '$.success') = 0
		AND json_extract(data, '$.error_type') IS NOT NULL
		GROUP BY json_extract(data, '$.error_type')
		HAVING COUNT(*) >= 2
		ORDER BY frequency DESC
		LIMIT 5
	`;

	const result = await db.query(query, []);
	const rows = result.rows as Array<{
		error_type: string;
		frequency: number;
	}>;

	for (const row of rows) {
		patterns.push({
			pattern: row.error_type,
			frequency: row.frequency,
			recommendation: getPatternRecommendation(row.error_type),
		});
	}

	return patterns;
}

/**
 * Generate recommendation for a failure pattern.
 *
 * @param errorType - Type of error pattern (e.g., "type_error", "timeout", "conflict")
 * @returns Recommendation string for addressing the pattern
 *
 * @example
 * ```typescript
 * getPatternRecommendation("type_error");
 * // Returns: "Add explicit type annotations and null checks"
 *
 * getPatternRecommendation("unknown_error");
 * // Returns: "Address unknown_error issues"
 * ```
 */
function getPatternRecommendation(errorType: string): string {
	// Common patterns and their recommendations
	const recommendations: Record<string, string> = {
		type_error: "Add explicit type annotations and null checks",
		timeout: "Consider breaking into smaller tasks",
		conflict: "Check file reservations before editing",
		test_failure: "Run tests incrementally during implementation",
	};

	return recommendations[errorType] || `Address ${errorType} issues`;
}

// ============================================================================
// Violation Tracking and Metrics
// ============================================================================

/**
 * Track a coordinator violation event in the event store.
 *
 * Records when a coordinator attempts forbidden actions (editing files,
 * running tests, reserving files). These events feed violation analytics
 * for swarm health monitoring.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @param violation - Violation details
 * @returns Promise resolving to event ID
 *
 * @example
 * ```typescript
 * import { CoordinatorGuardError } from "./coordinator-guard";
 * 
 * try {
 *   // Coordinator attempts to edit file
 * } catch (error) {
 *   if (error instanceof CoordinatorGuardError) {
 *     await trackCoordinatorViolation(swarmMail, {
 *       project_key: "/abs/path/to/project",
 *       session_id: "session-123",
 *       epic_id: "mjudv5mwh66",
 *       violation_type: error.violationType,
 *       payload: error.payload,
 *     });
 *   }
 * }
 * ```
 */
export async function trackCoordinatorViolation(
	swarmMail: SwarmMailAdapter,
	violation: {
		project_key: string;
		session_id: string;
		epic_id: string;
		violation_type:
			| "coordinator_edited_file"
			| "coordinator_ran_tests"
			| "coordinator_reserved_files";
		payload: Record<string, unknown>;
	},
): Promise<number> {
	const db = await swarmMail.getDatabase();

	const query = `
		INSERT INTO events (type, project_key, timestamp, data)
		VALUES (?, ?, ?, ?)
		RETURNING id
	`;

	const data = JSON.stringify({
		session_id: violation.session_id,
		epic_id: violation.epic_id,
		event_type: "VIOLATION",
		violation_type: violation.violation_type,
		payload: violation.payload,
	});

	const result = await db.query(query, [
		"coordinator_violation",
		violation.project_key,
		Date.now(),
		data,
	]);

	return (result.rows[0] as { id: number }).id;
}

/**
 * Get violation analytics from coordinator guard events.
 *
 * Analyzes coordinator_violation events to calculate total violations,
 * breakdown by type, and violation rate relative to total coordination
 * actions. Used in swarm_status output to surface coordinator discipline.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @param projectKey - Optional project key to filter violations
 * @returns Promise resolving to violation analytics
 *
 * @example
 * ```typescript
 * const analytics = await getViolationAnalytics(swarmMail);
 * // Returns: {
 * //   totalViolations: 12,
 * //   byType: [
 * //     { violationType: "coordinator_edited_file", count: 8, percentage: 66.67 },
 * //     { violationType: "coordinator_ran_tests", count: 3, percentage: 25.00 },
 * //     { violationType: "coordinator_reserved_files", count: 1, percentage: 8.33 }
 * //   ],
 * //   violationRate: 2.4  // 12 violations per 500 coordination actions = 2.4%
 * // }
 * ```
 */
export async function getViolationAnalytics(
	swarmMail: SwarmMailAdapter,
	projectKey?: string,
): Promise<ViolationAnalytics> {
	const db = await swarmMail.getDatabase();

	// Query violation events, optionally filtered by project
	const violationsQuery = projectKey
		? `
		SELECT data
		FROM events
		WHERE type = 'coordinator_violation'
		AND project_key = ?
		ORDER BY timestamp DESC
	`
		: `
		SELECT data
		FROM events
		WHERE type = 'coordinator_violation'
		ORDER BY timestamp DESC
	`;

	const params = projectKey ? [projectKey] : [];
	const result = await db.query(violationsQuery, params);

	if (!result.rows || result.rows.length === 0) {
		return {
			totalViolations: 0,
			byType: [],
			violationRate: 0,
		};
	}

	// Aggregate violations by type
	const violationCounts = new Map<string, number>();
	let totalViolations = 0;

	for (const row of result.rows as Array<{ data: string }>) {
		try {
			const data = JSON.parse(row.data);
			const violationType = data.violation_type;

			if (violationType) {
				violationCounts.set(
					violationType,
					(violationCounts.get(violationType) || 0) + 1,
				);
				totalViolations++;
			}
		} catch (e) {
			// Skip malformed data
			continue;
		}
	}

	// Convert to sorted array
	const byType = Array.from(violationCounts.entries())
		.sort((a, b) => b[1] - a[1]) // Sort by count descending
		.map(([violationType, count]) => ({
			violationType,
			count,
			percentage: (count / totalViolations) * 100,
		}));

	// Calculate violation rate (violations per 100 coordination events)
	// Coordination events include: worker_spawned, review_feedback, message_sent (to workers)
	const coordinationQuery = projectKey
		? `
		SELECT COUNT(*) as count
		FROM events
		WHERE type IN ('worker_spawned', 'review_feedback', 'message_sent')
		AND project_key = ?
	`
		: `
		SELECT COUNT(*) as count
		FROM events
		WHERE type IN ('worker_spawned', 'review_feedback', 'message_sent')
	`;

	const coordResult = await db.query(coordinationQuery, params);
	const coordinationCount = (coordResult.rows[0] as { count: number })?.count || 0;

	const violationRate =
		coordinationCount > 0 ? (totalViolations / coordinationCount) * 100 : 0;

	return {
		totalViolations,
		byType,
		violationRate,
	};
}

/**
 * Get analytics for coordinator compaction events.
 *
 * Queries coordinator_compaction events to calculate:
 * - Total compaction attempts by type (prompt_generated vs detection_failed)
 * - Average prompt size for successful compactions
 * - Success/failure rate
 * - Recent prompts with preview (truncated to 200 chars)
 * - Confidence distribution
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @returns Promise resolving to compaction analytics
 *
 * @example
 * ```typescript
 * const analytics = await getCompactionAnalytics(swarmMail);
 * // Returns: {
 * //   totalEvents: 83,
 * //   byType: { prompt_generated: 72, detection_failed: 11 },
 * //   avgPromptSize: 4800,
 * //   successRate: 86.7,
 * //   recentPrompts: [
 * //     { timestamp: "2025-12-25T10:00:00Z", length: 5200, preview: "Epic bd-123...", confidence: "high" }
 * //   ],
 * //   byConfidence: { high: 60, medium: 12, low: 11 }
 * // }
 * ```
 */
export async function getCompactionAnalytics(
	swarmMail: SwarmMailAdapter,
): Promise<CompactionAnalytics> {
	const db = await swarmMail.getDatabase();

	// Query all coordinator_compaction events
	const query = `
		SELECT data, timestamp
		FROM events
		WHERE type = 'coordinator_compaction'
		ORDER BY timestamp DESC
	`;

	const result = await db.query(query, []);

	if (!result.rows || result.rows.length === 0) {
		return {
			totalEvents: 0,
			byType: { 
				prompt_generated: 0, 
				detection_complete: 0,
				context_injected: 0,
				resumption_started: 0,
				tool_call_tracked: 0,
			},
			avgPromptSize: 0,
			successRate: 0,
			recentPrompts: [],
			byConfidence: { high: 0, medium: 0, low: 0 },
		};
	}

	// Aggregate metrics
	const byType: Record<string, number> = {};
	const byConfidence = { high: 0, medium: 0, low: 0 };
	const promptSizes: number[] = [];
	const recentPrompts: CompactionPromptPreview[] = [];
	let totalEvents = 0;
	let successfulCompactions = 0;

	for (const row of result.rows as Array<{ data: string; timestamp: number }>) {
		try {
			const data = JSON.parse(row.data);
			
			// Check for event_type COMPACTION (from coordinator events)
			if (data.event_type === "COMPACTION") {
				totalEvents++;
				
				// compaction_type is the sub-type (prompt_generated, detection_complete, etc.)
				const compactionType = data.compaction_type || "unknown";
				byType[compactionType] = (byType[compactionType] || 0) + 1;

				// Track confidence from payload
				if (data.payload?.confidence) {
					const conf = data.payload.confidence.toLowerCase();
					if (conf in byConfidence) {
						byConfidence[conf as keyof typeof byConfidence]++;
					}
				}

				// Track successful compactions (those that generated prompts)
				if (compactionType === "prompt_generated") {
					successfulCompactions++;

					// Track prompt size from payload
					if (data.payload?.prompt_length) {
						promptSizes.push(data.payload.prompt_length);
					}

					// Add to recent prompts (limit to 10)
					if (recentPrompts.length < 10) {
						const preview: CompactionPromptPreview = {
							timestamp: new Date(row.timestamp).toISOString(),
							length: data.payload?.prompt_length || 0,
							confidence: data.payload?.confidence,
						};

						// Add truncated preview if full_prompt exists
						if (data.payload?.full_prompt) {
							const fullPrompt = data.payload.full_prompt;
							preview.preview =
								fullPrompt.length <= 200
									? fullPrompt
									: fullPrompt.slice(0, 200) + "...";
						}

						recentPrompts.push(preview);
					}
				}
			}
		} catch (e) {
			// Skip malformed data
			continue;
		}
	}

	// Calculate average prompt size
	const avgPromptSize =
		promptSizes.length > 0
			? promptSizes.reduce((sum, size) => sum + size, 0) / promptSizes.length
			: 0;

	// Calculate success rate
	const successRate =
		totalEvents > 0 ? (successfulCompactions / totalEvents) * 100 : 0;

	return {
		totalEvents,
		byType: {
			prompt_generated: byType.prompt_generated || 0,
			detection_complete: byType.detection_complete || 0,
			context_injected: byType.context_injected || 0,
			resumption_started: byType.resumption_started || 0,
			tool_call_tracked: byType.tool_call_tracked || 0,
			...byType,
		},
		avgPromptSize: Math.round(avgPromptSize),
		successRate: Math.round(successRate * 100) / 100,
		recentPrompts,
		byConfidence,
	};
}
