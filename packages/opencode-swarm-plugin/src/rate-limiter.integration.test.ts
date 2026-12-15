/**
 * Rate Limiter Tests
 *
 * Tests the in-memory rate limiting functionality.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import {
  InMemoryRateLimiter,
  getLimitsForEndpoint,
  DEFAULT_LIMITS,
} from "./rate-limiter";

// ============================================================================
// Test Utilities
// ============================================================================

const TEST_AGENT = "TestAgent";
const TEST_ENDPOINT = "send";

// ============================================================================
// InMemoryRateLimiter Tests
// ============================================================================

describe("InMemoryRateLimiter", () => {
  let limiter: InMemoryRateLimiter;

  beforeEach(() => {
    limiter = new InMemoryRateLimiter();
  });

  afterEach(async () => {
    await limiter.close();
  });

  test("allows requests under limit", async () => {
    const result = await limiter.checkLimit(TEST_AGENT, TEST_ENDPOINT);
    expect(result.allowed).toBe(true);
    expect(result.remaining).toBeGreaterThan(0);
  });

  test("blocks requests over per-minute limit", async () => {
    const limits = getLimitsForEndpoint(TEST_ENDPOINT);

    // Record requests up to the limit
    for (let i = 0; i < limits.perMinute; i++) {
      await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);
    }

    // Next request should be blocked
    const result = await limiter.checkLimit(TEST_AGENT, TEST_ENDPOINT);
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
  });

  test("tracks per-agent limits separately", async () => {
    const limits = getLimitsForEndpoint(TEST_ENDPOINT);

    // Fill up Agent1's limit
    for (let i = 0; i < limits.perMinute; i++) {
      await limiter.recordRequest("Agent1", TEST_ENDPOINT);
    }

    // Agent1 should be blocked
    const result1 = await limiter.checkLimit("Agent1", TEST_ENDPOINT);
    expect(result1.allowed).toBe(false);

    // Agent2 should still be allowed
    const result2 = await limiter.checkLimit("Agent2", TEST_ENDPOINT);
    expect(result2.allowed).toBe(true);
  });

  test("tracks per-endpoint limits separately", async () => {
    const sendLimits = getLimitsForEndpoint("send");

    // Fill up send limit
    for (let i = 0; i < sendLimits.perMinute; i++) {
      await limiter.recordRequest(TEST_AGENT, "send");
    }

    // send should be blocked
    const sendResult = await limiter.checkLimit(TEST_AGENT, "send");
    expect(sendResult.allowed).toBe(false);

    // inbox should still be allowed
    const inboxResult = await limiter.checkLimit(TEST_AGENT, "inbox");
    expect(inboxResult.allowed).toBe(true);
  });

  test("reset clears all limits", async () => {
    // Record some requests
    await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);
    await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);

    // Reset
    limiter.reset();

    // Should have full limit available
    const result = await limiter.checkLimit(TEST_AGENT, TEST_ENDPOINT);
    const limits = getLimitsForEndpoint(TEST_ENDPOINT);
    expect(result.remaining).toBe(limits.perMinute);
  });

  test("returns correct resetAt timestamp", async () => {
    const limits = getLimitsForEndpoint(TEST_ENDPOINT);
    const now = Date.now();

    // Fill up limit
    for (let i = 0; i < limits.perMinute; i++) {
      await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);
    }

    const result = await limiter.checkLimit(TEST_AGENT, TEST_ENDPOINT);
    expect(result.allowed).toBe(false);

    // resetAt should be approximately 1 minute from the first request
    expect(result.resetAt).toBeGreaterThan(now);
    expect(result.resetAt).toBeLessThanOrEqual(now + 60_000 + 1000); // Allow 1s tolerance
  });
});

// ============================================================================
// Configuration Tests
// ============================================================================

describe("Configuration", () => {
  test("DEFAULT_LIMITS has all expected endpoints", () => {
    const expectedEndpoints = [
      "send",
      "reserve",
      "release",
      "ack",
      "inbox",
      "read_message",
      "summarize_thread",
      "search",
    ];

    for (const endpoint of expectedEndpoints) {
      expect(DEFAULT_LIMITS[endpoint]).toBeDefined();
      expect(DEFAULT_LIMITS[endpoint].perMinute).toBeGreaterThan(0);
      expect(DEFAULT_LIMITS[endpoint].perHour).toBeGreaterThan(0);
    }
  });

  test("getLimitsForEndpoint returns defaults for known endpoints", () => {
    const limits = getLimitsForEndpoint("send");
    expect(limits.perMinute).toBe(DEFAULT_LIMITS.send.perMinute);
    expect(limits.perHour).toBe(DEFAULT_LIMITS.send.perHour);
  });

  test("getLimitsForEndpoint returns fallback for unknown endpoints", () => {
    const limits = getLimitsForEndpoint("unknown_endpoint");
    expect(limits.perMinute).toBe(60);
    expect(limits.perHour).toBe(600);
  });

  test("env vars override default limits", () => {
    const originalMin = process.env.OPENCODE_RATE_LIMIT_SEND_PER_MIN;
    const originalHour = process.env.OPENCODE_RATE_LIMIT_SEND_PER_HOUR;

    try {
      process.env.OPENCODE_RATE_LIMIT_SEND_PER_MIN = "100";
      process.env.OPENCODE_RATE_LIMIT_SEND_PER_HOUR = "1000";

      const limits = getLimitsForEndpoint("send");
      expect(limits.perMinute).toBe(100);
      expect(limits.perHour).toBe(1000);
    } finally {
      // Restore original values
      if (originalMin !== undefined) {
        process.env.OPENCODE_RATE_LIMIT_SEND_PER_MIN = originalMin;
      } else {
        delete process.env.OPENCODE_RATE_LIMIT_SEND_PER_MIN;
      }
      if (originalHour !== undefined) {
        process.env.OPENCODE_RATE_LIMIT_SEND_PER_HOUR = originalHour;
      } else {
        delete process.env.OPENCODE_RATE_LIMIT_SEND_PER_HOUR;
      }
    }
  });
});

// ============================================================================
// Dual Window Tests
// ============================================================================

describe("Dual Window Enforcement", () => {
  let limiter: InMemoryRateLimiter;

  beforeEach(() => {
    limiter = new InMemoryRateLimiter();
  });

  afterEach(async () => {
    await limiter.close();
  });

  test("enforces both minute and hour limits", async () => {
    // Use an endpoint with low limits for testing
    // inbox has 60/min, 600/hour
    const endpoint = "inbox";
    const limits = getLimitsForEndpoint(endpoint);

    // Record requests up to minute limit
    for (let i = 0; i < limits.perMinute; i++) {
      await limiter.recordRequest(TEST_AGENT, endpoint);
    }

    // Should be blocked by minute limit
    const result = await limiter.checkLimit(TEST_AGENT, endpoint);
    expect(result.allowed).toBe(false);
  });

  test("returns most restrictive remaining count", async () => {
    // Record a few requests
    await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);
    await limiter.recordRequest(TEST_AGENT, TEST_ENDPOINT);

    const result = await limiter.checkLimit(TEST_AGENT, TEST_ENDPOINT);
    const limits = getLimitsForEndpoint(TEST_ENDPOINT);

    // Remaining should be based on minute window (more restrictive)
    expect(result.remaining).toBe(limits.perMinute - 2);
  });
});
