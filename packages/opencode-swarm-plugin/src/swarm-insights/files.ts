/**
 * Swarm Insights — file insights, gotchas, failure history and rejections
 */
import type { SwarmMailAdapter } from "swarm-mail";
import { getMemoryAdapter } from "../memory-tools.js";
import type {
  FileInsight,
  FileFailureHistory,
  RejectionAnalytics,
} from "./types.js";
// ============================================================================
// File Insights
// ============================================================================

/**
 * Get insights for specific files based on historical outcomes.
 *
 * Queries the event store for failures involving these files and
 * semantic memory for file-specific gotchas.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @param files - Array of file paths to analyze
 * @returns Promise resolving to array of file-specific insights including failure counts and gotchas
 *
 * @example
 * ```typescript
 * const insights = await getFileInsights(swarmMail, ["src/auth.ts", "src/db.ts"]);
 * // Returns: [
 * //   { file: "src/auth.ts", failureCount: 3, lastFailure: "2025-12-20T10:30:00Z", gotchas: [...] }
 * // ]
 * ```
 */
export async function getFileInsights(
	swarmMail: SwarmMailAdapter,
	files: string[],
): Promise<FileInsight[]> {
	if (files.length === 0) return [];

	const db = await swarmMail.getDatabase();
	const insights: FileInsight[] = [];

	for (const file of files) {
		// Query for failures involving this file
		const query = `
			SELECT 
				COUNT(*) as failure_count,
				MAX(timestamp) as last_failure
			FROM events
			WHERE type = 'subtask_outcome'
			AND json_extract(data, '$.success') = 0
			AND (
				json_extract(data, '$.actual_files') LIKE ?
				OR json_extract(data, '$.planned_files') LIKE ?
			)
		`;

		const result = await db.query(query, [`%${file}%`, `%${file}%`]);
		const row = result.rows[0] as {
			failure_count: number;
			last_failure: string | null;
		};

		if (row && row.failure_count > 0) {
			// Query semantic memory for gotchas (simplified - would use actual memory search)
			const gotchas = await getFileGotchas(swarmMail, file);

			insights.push({
				file,
				failureCount: row.failure_count,
				lastFailure: row.last_failure,
				gotchas,
			});
		}
	}

	return insights;
}


/**
 * Get file-specific gotchas from semantic memory (hivemind).
 *
 * Queries semantic memory for learnings related to a specific file.
 * Used in worker prompts to surface historical issues/warnings.
 *
 * Strategy:
 * 1. Query hivemind with file path + "gotcha pitfall warning" keywords
 * 2. Filter results to only include memories that mention the specific file
 * 3. Return top 3 learnings, truncated to ~100 chars each for context efficiency
 *
 * @param _swarmMail - SwarmMail adapter (unused, kept for API consistency)
 * @param file - File path to query learnings for
 * @returns Promise resolving to array of gotcha strings (max 3)
 *
 * @example
 * ```typescript
 * const gotchas = await getFileGotchas(swarmMail, "src/auth.ts");
 * // Returns semantic memory learnings like:
 * // ["OAuth tokens need 5min buffer before expiry to avoid race conditions in src/auth.ts", ...]
 * ```
 */
export async function getFileGotchas(
	_swarmMail: SwarmMailAdapter,
	file: string,
): Promise<string[]> {
	try {
		const memoryAdapter = await getMemoryAdapter();
		
		// Query hivemind with file path as context
		const result = await memoryAdapter.find({
			query: `${file} gotcha pitfall warning`,
			limit: 10, // Get more results to filter by file match
		});
		
		if (result.count === 0) {
			return [];
		}
		
		// Filter for results that actually mention the specific file, take top 3
		const fileSpecific = result.results
			.filter(memory => memory.content.includes(file))
			.slice(0, 3);
		
		// Truncate each gotcha to ~100 chars for context efficiency
		return fileSpecific.map((memory) =>
			memory.content.length <= 100
				? memory.content
				: memory.content.slice(0, 100) + "...",
		);
	} catch (error) {
		// Gracefully handle errors - return empty array on failure
		console.warn(`Failed to query file gotchas for ${file}:`, error);
		return [];
	}
}

/**
 * Get failure history for specific files from review feedback events.
 *
 * Queries the event store for review_feedback events where status="needs_changes"
 * and aggregates rejection reasons by file. Returns top 3 most common issues per file.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @param files - Array of file paths to query history for
 * @returns Promise resolving to array of file failure histories with rejection counts and top issues
 *
 * @example
 * ```typescript
 * const history = await getFileFailureHistory(swarmMail, ["src/auth.ts", "src/db.ts"]);
 * // Returns: [
 * //   { file: "src/auth.ts", rejectionCount: 3, topIssues: ["Missing null checks", "Forgot rate limiting"] }
 * // ]
 * ```
 */
export async function getFileFailureHistory(
	swarmMail: SwarmMailAdapter,
	files: string[],
): Promise<FileFailureHistory[]> {
	if (files.length === 0) return [];

	const db = await swarmMail.getDatabase();
	const histories: FileFailureHistory[] = [];

	for (const file of files) {
		// Query for review_feedback events with needs_changes status
		// The issues field contains JSON array of ReviewIssue objects
		const query = `
			SELECT data
			FROM events
			WHERE type = 'review_feedback'
			AND json_extract(data, '$.status') = 'needs_changes'
			AND json_extract(data, '$.issues') LIKE ?
		`;

		const result = await db.query(query, [`%${file}%`]);
		
		if (!result.rows || result.rows.length === 0) {
			continue;
		}

		// Aggregate issues by file
		const issueTexts: string[] = [];
		for (const row of result.rows as Array<{ data: string }>) {
			try {
				const data = JSON.parse(row.data);
				const issuesStr = data.issues;
				if (!issuesStr) continue;
				
				const issues = JSON.parse(issuesStr);
				for (const issue of issues) {
					if (issue.file === file) {
						issueTexts.push(issue.issue);
					}
				}
			} catch (e) {
				// Skip malformed data
				continue;
			}
		}

		if (issueTexts.length === 0) {
			continue;
		}

		// Count frequency of each issue text
		const issueCounts = new Map<string, number>();
		for (const text of issueTexts) {
			issueCounts.set(text, (issueCounts.get(text) || 0) + 1);
		}

		// Sort by frequency and take top 3
		const topIssues = Array.from(issueCounts.entries())
			.sort((a, b) => b[1] - a[1])
			.slice(0, 3)
			.map(([text]) => text);

		histories.push({
			file,
			rejectionCount: issueTexts.length,
			topIssues,
		});
	}

	return histories;
}

/**
 * Get rejection analytics from review feedback events.
 *
 * Analyzes review_feedback events to calculate approval/rejection rates and
 * categorize common rejection reasons. Returns aggregated analytics suitable
 * for the swarm stats --rejections dashboard.
 *
 * @param swarmMail - SwarmMail adapter for database access
 * @returns Promise resolving to rejection analytics with rates and categorized reasons
 *
 * @example
 * ```typescript
 * const analytics = await getRejectionAnalytics(swarmMail);
 * // Returns: {
 * //   totalReviews: 449,
 * //   approved: 175,
 * //   rejected: 274,
 * //   approvalRate: 38.97,
 * //   topReasons: [
 * //     { category: "Missing tests", count: 89, percentage: 32.48 },
 * //     { category: "Type errors", count: 67, percentage: 24.45 }
 * //   ]
 * // }
 * ```
 */
export async function getRejectionAnalytics(
	swarmMail: SwarmMailAdapter,
): Promise<RejectionAnalytics> {
	const db = await swarmMail.getDatabase();

	// Query all review_feedback events
	const query = `
		SELECT data
		FROM events
		WHERE type = 'review_feedback'
		ORDER BY timestamp DESC
	`;

	const result = await db.query(query, []);
	
	if (!result.rows || result.rows.length === 0) {
		return {
			totalReviews: 0,
			approved: 0,
			rejected: 0,
			approvalRate: 0,
			topReasons: [],
		};
	}

	let approved = 0;
	let rejected = 0;
	const reasonCounts = new Map<string, number>();

	for (const row of result.rows as Array<{ data: string }>) {
		try {
			const data = JSON.parse(row.data);
			
			if (data.status === "approved") {
				approved++;
			} else if (data.status === "needs_changes") {
				rejected++;

				// Parse issues and categorize
				if (data.issues) {
					const issues = JSON.parse(data.issues);
					for (const issue of issues) {
						const category = categorizeRejectionReason(issue.issue);
						reasonCounts.set(category, (reasonCounts.get(category) || 0) + 1);
					}
				}
			}
		} catch (e) {
			// Skip malformed data
			continue;
		}
	}

	const totalReviews = approved + rejected;
	const approvalRate = totalReviews > 0 ? (approved / totalReviews) * 100 : 0;

	// Sort reasons by count and take top 5
	const topReasons = Array.from(reasonCounts.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, 5)
		.map(([category, count]) => ({
			category,
			count,
			percentage: rejected > 0 ? (count / rejected) * 100 : 0,
		}));

	return {
		totalReviews,
		approved,
		rejected,
		approvalRate,
		topReasons,
	};
}

/**
 * Categorize a rejection reason into a standard category.
 *
 * Uses pattern matching to group similar issues into categories for analytics.
 *
 * @param reason - Raw rejection reason text from review feedback
 * @returns Categorized reason string
 *
 * @example
 * ```typescript
 * categorizeRejectionReason("Missing tests for login function");
 * // Returns: "Missing tests"
 *
 * categorizeRejectionReason("Type error: undefined is not assignable");
 * // Returns: "Type errors"
 * ```
 */
function categorizeRejectionReason(reason: string): string {
	const lowerReason = reason.toLowerCase();

	// Test-related issues
	if (
		lowerReason.includes("test") ||
		lowerReason.includes("spec") ||
		lowerReason.includes("coverage")
	) {
		return "Missing tests";
	}

	// Type-related issues
	if (
		lowerReason.includes("type") ||
		lowerReason.includes("undefined") ||
		lowerReason.includes("null") ||
		lowerReason.includes("assignable")
	) {
		return "Type errors";
	}

	// Implementation completeness issues
	if (
		lowerReason.includes("incomplete") ||
		lowerReason.includes("missing") ||
		lowerReason.includes("forgot") ||
		lowerReason.includes("didn't implement")
	) {
		return "Incomplete implementation";
	}

	// Wrong file issues
	if (
		lowerReason.includes("wrong file") ||
		lowerReason.includes("modified incorrect") ||
		lowerReason.includes("shouldn't have changed")
	) {
		return "Wrong file modified";
	}

	// Performance issues
	if (
		lowerReason.includes("performance") ||
		lowerReason.includes("slow") ||
		lowerReason.includes("inefficient")
	) {
		return "Performance issue";
	}

	// Security issues
	if (
		lowerReason.includes("security") ||
		lowerReason.includes("vulnerability") ||
		lowerReason.includes("unsafe")
	) {
		return "Security vulnerability";
	}

	// Error handling issues
	if (
		lowerReason.includes("error handling") ||
		lowerReason.includes("try/catch") ||
		lowerReason.includes("exception")
	) {
		return "Missing error handling";
	}

	// Default to "Other"
	return "Other";
}
