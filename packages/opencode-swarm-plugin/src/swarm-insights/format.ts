/**
 * Swarm Insights — prompt formatting
 */
import type {
  InsightsBundle,
  FormatOptions,
  FileFailureHistory,
} from "./types.js";
// ============================================================================
// Prompt Formatting
// ============================================================================

/**
 * Format insights bundle for prompt injection.
 *
 * Produces a concise, context-efficient summary suitable for
 * inclusion in coordinator or worker prompts.
 *
 * @param bundle - Insights bundle containing strategies, files, and patterns
 * @param options - Formatting options (maxTokens defaults to 500)
 * @returns Formatted markdown string for prompt injection, or empty string if no insights
 *
 * @example
 * ```typescript
 * const bundle = {
 *   strategies: [{ strategy: "file-based", successRate: 85.5, totalAttempts: 12, recommendation: "..." }],
 *   files: [{ file: "src/auth.ts", failureCount: 2, lastFailure: null, gotchas: [] }],
 *   patterns: [{ pattern: "type_error", frequency: 3, recommendation: "Add type checks" }]
 * };
 * const formatted = formatInsightsForPrompt(bundle, { maxTokens: 300 });
 * // Returns formatted markdown with top 3 strategies, top 5 files, top 3 patterns
 * ```
 */
export function formatInsightsForPrompt(
	bundle: InsightsBundle,
	options: FormatOptions = {},
): string {
	const { maxTokens = 500 } = options;
	const sections: string[] = [];

	// Format strategy insights
	if (bundle.strategies && bundle.strategies.length > 0) {
		const strategyLines = bundle.strategies
			.slice(0, 3) // Top 3 strategies
			.map(
				(s) =>
					`- ${s.strategy}: ${s.successRate.toFixed(0)}% success (${s.totalAttempts} attempts)`,
			);
		sections.push(`**Strategy Performance:**\n${strategyLines.join("\n")}`);
	}

	// Format file insights
	if (bundle.files && bundle.files.length > 0) {
		const fileLines = bundle.files.slice(0, 5).map((f) => {
			const gotchaStr =
				f.gotchas.length > 0 ? ` - ${f.gotchas[0]}` : "";
			return `- ${f.file}: ${f.failureCount} past failures${gotchaStr}`;
		});
		sections.push(`**File-Specific Gotchas:**\n${fileLines.join("\n")}`);
	}

	// Format pattern insights
	if (bundle.patterns && bundle.patterns.length > 0) {
		const patternLines = bundle.patterns
			.slice(0, 3)
			.map((p) => `- ${p.pattern} (${p.frequency}x): ${p.recommendation}`);
		sections.push(`**Common Pitfalls:**\n${patternLines.join("\n")}`);
	}

	if (sections.length === 0) {
		return "";
	}

	let result = sections.join("\n\n");

	// Truncate to fit token budget (rough estimate: 4 chars per token)
	const maxChars = maxTokens * 4;
	if (result.length > maxChars) {
		result = result.slice(0, maxChars - 3) + "...";
	}

	return result;
}

// ============================================================================
// File History Warnings (for Worker Prompts)
// ============================================================================

/**
 * Format file failure history as warnings for worker prompts.
 *
 * Produces a concise warning section showing which files have caused
 * previous workers to fail review, with the top issues encountered.
 *
 * Limits output to fit context budget (~300 tokens).
 *
 * @param histories - Array of file failure histories
 * @returns Formatted warning section with emoji header, or empty string if no histories
 *
 * @example
 * ```typescript
 * const histories = [
 *   { file: "src/auth.ts", rejectionCount: 3, topIssues: ["Missing null checks", "Forgot rate limiting"] }
 * ];
 * const warnings = formatFileHistoryWarnings(histories);
 * // Returns:
 * // ⚠️ FILE HISTORY WARNINGS:
 * // - src/auth.ts: 3 previous workers rejected for missing null checks, forgot rate limiting
 * ```
 */
export function formatFileHistoryWarnings(
	histories: FileFailureHistory[],
): string {
	if (histories.length === 0) {
		return "";
	}

	const lines: string[] = ["⚠️ FILE HISTORY WARNINGS:"];

	for (const history of histories) {
		// Format: "- file: N previous workers rejected for issue1, issue2"
		const workerText = history.rejectionCount === 1
			? "1 previous worker rejected"
			: `${history.rejectionCount} previous workers rejected`;
		
		const issuesText = history.topIssues.join(", ");

		lines.push(`- ${history.file}: ${workerText} for ${issuesText}`);
	}

	let result = lines.join("\n");

	// Respect context budget (~300 tokens ≈ 1200 chars)
	const maxChars = 300 * 4;
	if (result.length > maxChars) {
		result = result.slice(0, maxChars - 3) + "...";
	}

	return result;
}
