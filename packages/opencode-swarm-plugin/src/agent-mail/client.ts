/**
 * Agent Mail — MCP transport
 *
 * Retry/backoff, rate limiting, availability probing, and the self-healing
 * call wrapper that re-registers the project/agent after a server restart.
 */
import { isToolAvailable } from "../tool-availability.js";
import { getRateLimiter, type RateLimiter } from "../rate-limiter.js";
import { AGENT_MAIL_URL, RETRY_CONFIG, RECOVERY_CONFIG, DEFAULT_OPENCODE_MODEL } from "./config.js";
import { AgentMailError, RateLimitExceededError } from "./errors.js";
import type {
  AgentInfo,
  MCPResponse,
  MCPToolResult,
  ProjectInfo,
} from "./types.js";
import {
  bumpConsecutiveFailures,
  getConsecutiveFailures,
  isServerFunctional,
  resetConsecutiveFailures,
  restartServer,
} from "./recovery.js";

/** Cached availability check result */
let agentMailAvailable: boolean | null = null;

/**
 * Check if Agent Mail server is available (cached)
 */
export async function checkAgentMailAvailable(): Promise<boolean> {
  if (agentMailAvailable !== null) {
    return agentMailAvailable;
  }

  agentMailAvailable = await isToolAvailable("agent-mail");
  return agentMailAvailable;
}

/**
 * Reset availability cache (for testing)
 */
export function resetAgentMailCache(): void {
  agentMailAvailable = null;
}

/** Cached rate limiter instance */
let rateLimiter: RateLimiter | null = null;

/** Whether rate limiting is enabled (can be disabled via env var) */
const RATE_LIMITING_ENABLED =
  process.env.OPENCODE_RATE_LIMIT_DISABLED !== "true";

/**
 * Check rate limit for an endpoint and throw if exceeded
 *
 * @param agentName - The agent making the request
 * @param endpoint - The endpoint being accessed (e.g., "send", "inbox")
 * @throws RateLimitExceededError if rate limit is exceeded
 */
async function checkRateLimit(
  agentName: string,
  endpoint: string,
): Promise<void> {
  if (!RATE_LIMITING_ENABLED) {
    return;
  }

  if (!rateLimiter) {
    rateLimiter = await getRateLimiter();
  }

  const result = await rateLimiter.checkLimit(agentName, endpoint);
  if (!result.allowed) {
    throw new RateLimitExceededError(
      endpoint,
      result.remaining,
      result.resetAt,
    );
  }
}

/**
 * Record a request against the rate limit (call after successful request)
 *
 * @param agentName - The agent making the request
 * @param endpoint - The endpoint being accessed
 */
async function recordRateLimitedRequest(
  agentName: string,
  endpoint: string,
): Promise<void> {
  if (!RATE_LIMITING_ENABLED) {
    return;
  }

  if (!rateLimiter) {
    rateLimiter = await getRateLimiter();
  }

  await rateLimiter.recordRequest(agentName, endpoint);
}

/**
 * Reset rate limiter (for testing)
 */
export async function resetRateLimiterCache(): Promise<void> {
  if (rateLimiter) {
    await rateLimiter.close();
    rateLimiter = null;
  }
}

/**
 * Calculate delay with exponential backoff + jitter
 */
function calculateBackoffDelay(attempt: number): number {
  if (attempt === 0) return 0;

  const exponentialDelay = RETRY_CONFIG.baseDelayMs * Math.pow(2, attempt - 1);
  const cappedDelay = Math.min(exponentialDelay, RETRY_CONFIG.maxDelayMs);

  // Add jitter (±jitterPercent%)
  const jitterRange = cappedDelay * (RETRY_CONFIG.jitterPercent / 100);
  const jitter = (Math.random() * 2 - 1) * jitterRange;

  return Math.round(cappedDelay + jitter);
}

/**
 * Check if an error is retryable (transient network/server issues)
 */
function isRetryableError(error: unknown): boolean {
  if (error instanceof Error) {
    const message = error.message.toLowerCase();

    // Network errors
    if (
      message.includes("econnrefused") ||
      message.includes("econnreset") ||
      message.includes("socket") ||
      message.includes("network") ||
      message.includes("timeout") ||
      message.includes("aborted")
    ) {
      return true;
    }

    // Server errors (but not 500 which is usually a logic bug)
    if (error instanceof AgentMailError && error.code) {
      return error.code === 502 || error.code === 503 || error.code === 504;
    }

    // Generic "unexpected error" from server - might be recoverable with restart
    if (message.includes("unexpected error")) {
      return true;
    }
  }

  return false;
}

/**
 * Check if an error indicates the project was not found
 *
 * This happens when Agent Mail server restarts and loses project registrations.
 * The fix is to re-register the project and retry the operation.
 */
export function isProjectNotFoundError(error: unknown): boolean {
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    return (
      message.includes("project") &&
      (message.includes("not found") || message.includes("does not exist"))
    );
  }
  return false;
}

/**
 * Check if an error indicates the agent was not found
 *
 * Similar to project not found - server restart loses agent registrations.
 */
export function isAgentNotFoundError(error: unknown): boolean {
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    return (
      message.includes("agent") &&
      (message.includes("not found") || message.includes("does not exist"))
    );
  }
  return false;
}

/**
 * Execute a single MCP call (no retry)
 */
async function mcpCallOnce<T>(
  toolName: string,
  args: Record<string, unknown>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RETRY_CONFIG.timeoutMs);

  try {
    const response = await fetch(`${AGENT_MAIL_URL}/mcp/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: controller.signal,
    });

    clearTimeout(timeout);

    if (!response.ok) {
      throw new AgentMailError(
        `HTTP ${response.status}: ${response.statusText}`,
        toolName,
        response.status,
      );
    }

    const json = (await response.json()) as MCPResponse<MCPToolResult<T> | T>;

    if (json.error) {
      throw new AgentMailError(
        json.error.message,
        toolName,
        json.error.code,
        json.error.data,
      );
    }

    const result = json.result;

    // Handle wrapped response format (real Agent Mail server)
    // Check for isError first (error responses don't have structuredContent)
    if (result && typeof result === "object") {
      const wrapped = result as MCPToolResult<T>;

      // Check for error response (has isError: true but no structuredContent)
      if (wrapped.isError) {
        const errorText = wrapped.content?.[0]?.text || "Unknown error";
        throw new AgentMailError(errorText, toolName);
      }

      // Check for success response with structuredContent
      if ("structuredContent" in wrapped) {
        return wrapped.structuredContent as T;
      }
    }

    // Handle direct response format (mock server)
    return result as T;
  } catch (error) {
    clearTimeout(timeout);
    throw error;
  }
}

/**
 * Call an Agent Mail MCP tool with retry and auto-restart
 *
 * Features:
 * - Exponential backoff with jitter on retryable errors
 * - Auto-restart server after consecutive failures
 * - Timeout handling per request
 *
 * Handles both direct results (mock server) and wrapped results (real server).
 * Real Agent Mail returns: { content: [...], structuredContent: {...} }
 */
export async function mcpCall<T>(
  toolName: string,
  args: Record<string, unknown>,
): Promise<T> {
  let lastError: Error | null = null;
  let restartAttempted = false;

  for (let attempt = 0; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
    // Apply backoff delay (except first attempt)
    if (attempt > 0) {
      const delay = calculateBackoffDelay(attempt);
      console.warn(
        `[agent-mail] Retry ${attempt}/${RETRY_CONFIG.maxRetries} for ${toolName} after ${delay}ms`,
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }

    try {
      const result = await mcpCallOnce<T>(toolName, args);

      // Success - reset failure counter
      resetConsecutiveFailures();
      return result;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const errorMessage = lastError.message.toLowerCase();

      // Track consecutive failures
      bumpConsecutiveFailures();

      // Check if error is retryable
      const retryable = isRetryableError(error);

      // AGGRESSIVE: If it's an "unexpected error", restart immediately (once per call)
      const isUnexpectedError = errorMessage.includes("unexpected error");
      if (isUnexpectedError && !restartAttempted && RECOVERY_CONFIG.enabled) {
        console.warn(
          `[agent-mail] "${toolName}" got unexpected error, restarting server immediately...`,
        );
        restartAttempted = true;
        const restarted = await restartServer();
        if (restarted) {
          resetAgentMailCache();
          resetConsecutiveFailures();
          // Small delay to let server stabilize
          await new Promise((resolve) => setTimeout(resolve, 1000));
          // Don't count this attempt - retry immediately
          attempt--;
          continue;
        }
      }

      // Standard retry logic for other retryable errors
      if (
        !isUnexpectedError &&
        getConsecutiveFailures() >= RECOVERY_CONFIG.failureThreshold &&
        RECOVERY_CONFIG.enabled &&
        !restartAttempted
      ) {
        console.warn(
          `[agent-mail] ${getConsecutiveFailures()} consecutive failures, checking server health...`,
        );

        const healthy = await isServerFunctional();
        if (!healthy) {
          console.warn("[agent-mail] Server unhealthy, attempting restart...");
          restartAttempted = true;
          const restarted = await restartServer();
          if (restarted) {
            resetAgentMailCache();
            if (retryable) {
              attempt--;
              continue;
            }
          }
        }
      }

      // If error is not retryable, throw immediately
      if (!retryable) {
        console.warn(
          `[agent-mail] Non-retryable error for ${toolName}: ${lastError.message}`,
        );
        throw lastError;
      }

      // If this was the last retry, throw
      if (attempt === RETRY_CONFIG.maxRetries) {
        console.error(
          `[agent-mail] All ${RETRY_CONFIG.maxRetries} retries exhausted for ${toolName}`,
        );
        throw lastError;
      }
    }
  }

  // Should never reach here, but TypeScript needs it
  throw lastError || new Error("Unknown error in mcpCall");
}

/**
 * Re-register a project with Agent Mail server
 *
 * Called when we detect "Project not found" error, indicating server restart.
 * This is a lightweight operation that just ensures the project exists.
 */
async function reRegisterProject(projectKey: string): Promise<boolean> {
  try {
    console.warn(
      `[agent-mail] Re-registering project "${projectKey}" after server restart...`,
    );
    await mcpCall<ProjectInfo>("ensure_project", {
      human_key: projectKey,
    });
    console.warn(
      `[agent-mail] Project "${projectKey}" re-registered successfully`,
    );
    return true;
  } catch (error) {
    console.error(
      `[agent-mail] Failed to re-register project "${projectKey}":`,
      error,
    );
    return false;
  }
}

/**
 * Re-register an agent with Agent Mail server
 *
 * Called when we detect "Agent not found" error, indicating server restart.
 */
async function reRegisterAgent(
  projectKey: string,
  agentName: string,
  taskDescription?: string,
): Promise<boolean> {
  try {
    console.warn(
      `[agent-mail] Re-registering agent "${agentName}" for project "${projectKey}"...`,
    );
    await mcpCall<AgentInfo>("register_agent", {
      project_key: projectKey,
      program: "opencode",
      model: DEFAULT_OPENCODE_MODEL,
      name: agentName,
      task_description: taskDescription || "Re-registered after server restart",
    });
    console.warn(
      `[agent-mail] Agent "${agentName}" re-registered successfully`,
    );
    return true;
  } catch (error) {
    console.error(
      `[agent-mail] Failed to re-register agent "${agentName}":`,
      error,
    );
    return false;
  }
}

/**
 * MCP call with automatic project/agent re-registration on "not found" errors
 *
 * This is the self-healing wrapper that handles Agent Mail server restarts.
 * When the server restarts, it loses all project and agent registrations.
 * This wrapper detects those errors and automatically re-registers before retrying.
 *
 * Use this instead of raw mcpCall when you have project_key and agent_name context.
 *
 * @param toolName - The MCP tool to call
 * @param args - Arguments including project_key and optionally agent_name
 * @param options - Optional configuration for re-registration
 * @returns The result of the MCP call
 */
export async function mcpCallWithAutoInit<T>(
  toolName: string,
  args: Record<string, unknown> & { project_key: string; agent_name?: string },
  options?: {
    /** Task description for agent re-registration */
    taskDescription?: string;
    /** Max re-registration attempts (default: 1) */
    maxReregistrationAttempts?: number;
  },
): Promise<T> {
  const maxAttempts = options?.maxReregistrationAttempts ?? 1;
  let reregistrationAttempts = 0;

  while (true) {
    try {
      return await mcpCall<T>(toolName, args);
    } catch (error) {
      // Check if this is a recoverable "not found" error
      const isProjectError = isProjectNotFoundError(error);
      const isAgentError = isAgentNotFoundError(error);

      if (!isProjectError && !isAgentError) {
        // Not a recoverable error, rethrow
        throw error;
      }

      // Check if we've exhausted re-registration attempts
      if (reregistrationAttempts >= maxAttempts) {
        console.error(
          `[agent-mail] Exhausted ${maxAttempts} re-registration attempt(s) for ${toolName}`,
        );
        throw error;
      }

      reregistrationAttempts++;
      console.warn(
        `[agent-mail] Detected "${isProjectError ? "project" : "agent"} not found" for ${toolName}, ` +
          `attempting re-registration (attempt ${reregistrationAttempts}/${maxAttempts})...`,
      );

      // Re-register project first (always needed)
      const projectOk = await reRegisterProject(args.project_key);
      if (!projectOk) {
        throw error; // Can't recover without project
      }

      // Re-register agent if we have one and it was an agent error
      // (or if the original call needs an agent)
      if (args.agent_name && (isAgentError || toolName !== "ensure_project")) {
        const agentOk = await reRegisterAgent(
          args.project_key,
          args.agent_name,
          options?.taskDescription,
        );
        if (!agentOk) {
          // Agent re-registration failed, but project is OK
          // Some operations might still work, so continue
          console.warn(
            `[agent-mail] Agent re-registration failed, but continuing with retry...`,
          );
        }
      }

      // Retry the original call
      console.warn(
        `[agent-mail] Retrying ${toolName} after re-registration...`,
      );
      // Loop continues to retry
    }
  }
}

export { checkRateLimit, recordRateLimitedRequest };
