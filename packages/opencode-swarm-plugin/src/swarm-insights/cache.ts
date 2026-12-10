/**
 * Swarm Insights — insights cache
 */
import type { SwarmMailAdapter } from "swarm-mail";
import type { InsightsBundle } from "./types.js";
// ============================================================================
// Caching (for future optimization)
// ============================================================================

// Simple in-memory cache with TTL
const insightsCache = new Map<
	string,
	{ data: InsightsBundle; expires: number }
>();
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Get cached insights or compute fresh ones.
 *
 * Simple in-memory cache with 5-minute TTL to avoid redundant database queries.
 *
 * @param _swarmMail - SwarmMail adapter (currently unused, reserved for future cache invalidation)
 * @param cacheKey - Unique key for caching (e.g., "strategies:task-name" or "files:src/auth.ts")
 * @param computeFn - Function to compute fresh insights if cache miss
 * @returns Promise resolving to cached or freshly computed insights bundle
 *
 * @example
 * ```typescript
 * const insights = await getCachedInsights(
 *   swarmMail,
 *   "strategies:add-auth",
 *   async () => ({
 *     strategies: await getStrategyInsights(swarmMail, "add auth"),
 *   })
 * );
 * // First call: computes and caches. Subsequent calls within 5min: returns cached.
 * ```
 */
export async function getCachedInsights(
	_swarmMail: SwarmMailAdapter,
	cacheKey: string,
	computeFn: () => Promise<InsightsBundle>,
): Promise<InsightsBundle> {
	const cached = insightsCache.get(cacheKey);
	if (cached && cached.expires > Date.now()) {
		return cached.data;
	}

	const data = await computeFn();
	insightsCache.set(cacheKey, {
		data,
		expires: Date.now() + CACHE_TTL_MS,
	});

	return data;
}

/**
 * Clear the insights cache.
 *
 * Useful for testing or forcing fresh insights computation.
 *
 * @returns void
 *
 * @example
 * ```typescript
 * clearInsightsCache();
 * // All cached insights invalidated, next getCachedInsights() will recompute
 * ```
 */
export function clearInsightsCache(): void {
	insightsCache.clear();
}
