/**
 * Swarm Insights — strategy success rates
 */
import type { SwarmMailAdapter } from "swarm-mail";
import type { StrategyInsight } from "./types.js";
// ============================================================================
// Strategy Insights
// ============================================================================

/**
 * Get strategy success rates and recommendations for a task.
 *
 * Queries the event store for subtask_outcome events and calculates
 * success rates by strategy. Returns recommendations based on historical data.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @param _task - Task description (currently unused, reserved for future filtering)
 * @returns Promise resolving to array of strategy insights with success rates and recommendations
 *
 * @example
 * ```typescript
 * const insights = await getStrategyInsights(swarmMail, "Add authentication");
 * // Returns: [
 * //   { strategy: "file-based", successRate: 85.5, totalAttempts: 12, recommendation: "..." },
 * //   { strategy: "feature-based", successRate: 65.0, totalAttempts: 8, recommendation: "..." }
 * // ]
 * ```
 */
export async function getStrategyInsights(
	swarmMail: SwarmMailAdapter,
	_task: string,
): Promise<StrategyInsight[]> {
	const db = await swarmMail.getDatabase();

	const query = `
		SELECT 
			json_extract(data, '$.strategy') as strategy,
			COUNT(*) as total_attempts,
			SUM(CASE WHEN json_extract(data, '$.success') = 1 THEN 1 ELSE 0 END) as successes
		FROM events
		WHERE type = 'subtask_outcome'
		AND json_extract(data, '$.strategy') IS NOT NULL
		GROUP BY json_extract(data, '$.strategy')
		ORDER BY total_attempts DESC
	`;

	const result = await db.query(query, []);
	const rows = result.rows as Array<{
		strategy: string;
		total_attempts: number;
		successes: number;
	}>;

	return rows.map((row) => {
		const successRate = (row.successes / row.total_attempts) * 100;
		return {
			strategy: row.strategy,
			successRate: Math.round(successRate * 100) / 100,
			totalAttempts: row.total_attempts,
			recommendation: getStrategyRecommendation(row.strategy, successRate),
		};
	});
}

/**
 * Generate recommendation based on strategy and success rate.
 *
 * @param strategy - Strategy name (e.g., "file-based", "feature-based")
 * @param successRate - Success rate percentage (0-100)
 * @returns Recommendation string based on performance thresholds
 *
 * @example
 * ```typescript
 * getStrategyRecommendation("file-based", 85);
 * // Returns: "file-based is performing well (85% success)"
 *
 * getStrategyRecommendation("feature-based", 35);
 * // Returns: "AVOID feature-based - high failure rate (35%)"
 * ```
 */
function getStrategyRecommendation(strategy: string, successRate: number): string {
	if (successRate >= 80) {
		return `${strategy} is performing well (${successRate.toFixed(0)}% success)`;
	}
	if (successRate >= 60) {
		return `${strategy} is moderate - monitor for issues`;
	}
	if (successRate >= 40) {
		return `${strategy} has low success - consider alternatives`;
	}
	return `AVOID ${strategy} - high failure rate (${successRate.toFixed(0)}%)`;
}
