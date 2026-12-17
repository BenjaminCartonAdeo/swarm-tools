/**
 * Rate Limiter Module - In-memory rate limiting for Agent Mail
 *
 * Provides sliding window rate limiting with an in-memory backend.
 *
 * Features:
 * - Dual window enforcement: per-minute AND per-hour limits
 * - Configurable limits per endpoint via env vars
 * - Auto-cleanup of expired entries
 *
 * @example
 * ```typescript
 * // Get the global rate limiter
 * const limiter = await getRateLimiter();
 *
 * // Check if request is allowed
 * const result = await limiter.checkLimit("BlueLake", "send");
 * if (!result.allowed) {
 *   console.log(`Rate limited. Reset at ${result.resetAt}`);
 * }
 *
 * // Record a request after it completes
 * await limiter.recordRequest("BlueLake", "send");
 * ```
 */

// ============================================================================
// Types
// ============================================================================

/**
 * Result of checking a rate limit
 */
export interface RateLimitResult {
  /** Whether the request is allowed */
  allowed: boolean;
  /** Remaining requests in the most restrictive window */
  remaining: number;
  /** Unix timestamp (ms) when the limit resets */
  resetAt: number;
}

/**
 * Rate limiter interface
 */
export interface RateLimiter {
  /**
   * Check if a request is allowed under rate limits
   * Checks BOTH minute and hour windows - both must pass
   *
   * @param agentName - The agent making the request
   * @param endpoint - The endpoint being accessed
   * @returns Rate limit check result
   */
  checkLimit(agentName: string, endpoint: string): Promise<RateLimitResult>;

  /**
   * Record a request against the rate limit
   * Should be called AFTER the request succeeds
   *
   * @param agentName - The agent making the request
   * @param endpoint - The endpoint being accessed
   */
  recordRequest(agentName: string, endpoint: string): Promise<void>;

  /**
   * Close the rate limiter and release resources
   */
  close(): Promise<void>;
}

/**
 * Rate limit configuration for an endpoint
 */
export interface EndpointLimits {
  /** Requests allowed per minute */
  perMinute: number;
  /** Requests allowed per hour */
  perHour: number;
}

// ============================================================================
// Default Limits
// ============================================================================

/**
 * Default rate limits per endpoint
 * Can be overridden via OPENCODE_RATE_LIMIT_{ENDPOINT}_PER_MIN and _PER_HOUR
 */
export const DEFAULT_LIMITS: Record<string, EndpointLimits> = {
  send: { perMinute: 20, perHour: 200 },
  reserve: { perMinute: 10, perHour: 100 },
  release: { perMinute: 10, perHour: 100 },
  ack: { perMinute: 20, perHour: 200 },
  inbox: { perMinute: 60, perHour: 600 },
  read_message: { perMinute: 60, perHour: 600 },
  summarize_thread: { perMinute: 30, perHour: 300 },
  search: { perMinute: 30, perHour: 300 },
};

/**
 * Get rate limits for an endpoint, with env var overrides
 *
 * @param endpoint - The endpoint name
 * @returns Rate limits for the endpoint
 */
export function getLimitsForEndpoint(endpoint: string): EndpointLimits {
  const defaults = DEFAULT_LIMITS[endpoint] || { perMinute: 60, perHour: 600 };
  const upperEndpoint = endpoint.toUpperCase();

  const perMinuteEnv =
    process.env[`OPENCODE_RATE_LIMIT_${upperEndpoint}_PER_MIN`];
  const perHourEnv =
    process.env[`OPENCODE_RATE_LIMIT_${upperEndpoint}_PER_HOUR`];

  // Parse and validate env vars, fall back to defaults on NaN
  const parsedPerMinute = perMinuteEnv ? parseInt(perMinuteEnv, 10) : NaN;
  const parsedPerHour = perHourEnv ? parseInt(perHourEnv, 10) : NaN;

  return {
    perMinute: Number.isNaN(parsedPerMinute)
      ? defaults.perMinute
      : parsedPerMinute,
    perHour: Number.isNaN(parsedPerHour) ? defaults.perHour : parsedPerHour,
  };
}

// ============================================================================
// In-Memory Rate Limiter
// ============================================================================

/**
 * In-memory rate limiter
 *
 * Uses Map storage with timestamp arrays per key.
 * No persistence - resets on process restart.
 */
export class InMemoryRateLimiter implements RateLimiter {
  private storage: Map<string, number[]> = new Map();

  private buildKey(
    agentName: string,
    endpoint: string,
    window: "minute" | "hour",
  ): string {
    return `${agentName}:${endpoint}:${window}`;
  }

  async checkLimit(
    agentName: string,
    endpoint: string,
  ): Promise<RateLimitResult> {
    const limits = getLimitsForEndpoint(endpoint);
    const now = Date.now();

    const minuteResult = this.checkWindow(
      agentName,
      endpoint,
      "minute",
      limits.perMinute,
      now,
    );
    const hourResult = this.checkWindow(
      agentName,
      endpoint,
      "hour",
      limits.perHour,
      now,
    );

    // Return the most restrictive result (both windows must allow)
    if (!minuteResult.allowed) return minuteResult;
    if (!hourResult.allowed) return hourResult;

    return minuteResult.remaining <= hourResult.remaining
      ? minuteResult
      : hourResult;
  }

  private checkWindow(
    agentName: string,
    endpoint: string,
    window: "minute" | "hour",
    limit: number,
    now: number,
  ): RateLimitResult {
    const key = this.buildKey(agentName, endpoint, window);
    const windowDuration = window === "minute" ? 60_000 : 3_600_000;
    const windowStart = now - windowDuration;

    // Get and filter timestamps
    let timestamps = this.storage.get(key) || [];
    timestamps = timestamps.filter((t) => t > windowStart);
    this.storage.set(key, timestamps);

    const count = timestamps.length;
    const remaining = Math.max(0, limit - count);
    const allowed = count < limit;

    let resetAt = now + windowDuration;
    if (!allowed && timestamps.length > 0) {
      resetAt = timestamps[0] + windowDuration;
    }

    return { allowed, remaining, resetAt };
  }

  async recordRequest(agentName: string, endpoint: string): Promise<void> {
    const now = Date.now();

    // Record in both windows
    for (const window of ["minute", "hour"] as const) {
      const key = this.buildKey(agentName, endpoint, window);
      const timestamps = this.storage.get(key) || [];
      timestamps.push(now);
      this.storage.set(key, timestamps);
    }
  }

  async close(): Promise<void> {
    this.storage.clear();
  }

  /**
   * Reset all rate limits (for testing)
   */
  reset(): void {
    this.storage.clear();
  }
}

// ============================================================================
// Global Instance
// ============================================================================

let globalRateLimiter: RateLimiter | null = null;

/**
 * Get or create the global rate limiter instance
 */
export async function getRateLimiter(): Promise<RateLimiter> {
  if (!globalRateLimiter) {
    globalRateLimiter = new InMemoryRateLimiter();
  }
  return globalRateLimiter;
}
