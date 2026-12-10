/**
 * Swarm Insights — text truncation helper
 */
/**
 * Truncate text to specified max length with ellipsis.
 *
 * @param text - Text to truncate
 * @param maxLength - Maximum length (default 100)
 * @returns Truncated text with "..." suffix if needed
 */
export function truncateText(text: string, maxLength = 100): string {
	if (text.length <= maxLength) {
		return text;
	}
	return text.slice(0, maxLength) + "...";
}
