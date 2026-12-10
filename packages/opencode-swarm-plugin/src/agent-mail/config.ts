/**
 * Agent Mail — configuration and defaults
 */

const AGENT_MAIL_URL = "http://127.0.0.1:8765";
const MAX_INBOX_LIMIT = 5; // HARD CAP - never exceed this

/** Default OpenCode model for Agent Mail registration. */
const DEFAULT_OPENCODE_MODEL = "openai/gpt-5.2-codex";

/**
 * Default project directory for Agent Mail operations
 *
 * This is set by the plugin init to the actual working directory (from OpenCode).
 * Without this, tools might use the plugin's directory instead of the project's.
 *
 * Set this via setAgentMailProjectDirectory() before using tools.
 */
let agentMailProjectDirectory: string | null = null;

/**
 * Set the default project directory for Agent Mail operations
 *
 * Called during plugin initialization with the actual project directory.
 * This ensures agentmail_init uses the correct project path by default.
 */
export function setAgentMailProjectDirectory(directory: string): void {
  agentMailProjectDirectory = directory;
}

/**
 * Get the default project directory
 *
 * Returns the configured directory, or falls back to cwd if not set.
 */
export function getAgentMailProjectDirectory(): string {
  return agentMailProjectDirectory || process.cwd();
}

// Retry configuration
const RETRY_CONFIG = {
  maxRetries: parseInt(process.env.OPENCODE_AGENT_MAIL_MAX_RETRIES || "3"),
  baseDelayMs: parseInt(process.env.OPENCODE_AGENT_MAIL_BASE_DELAY_MS || "100"),
  maxDelayMs: parseInt(process.env.OPENCODE_AGENT_MAIL_MAX_DELAY_MS || "5000"),
  timeoutMs: parseInt(process.env.OPENCODE_AGENT_MAIL_TIMEOUT_MS || "10000"),
  jitterPercent: 20,
};

// Server recovery configuration
const RECOVERY_CONFIG = {
  /** Max consecutive failures before attempting restart (1 = restart on first "unexpected error") */
  failureThreshold: 1,
  /** Cooldown between restart attempts (ms) - 10 seconds */
  restartCooldownMs: 10000,
  /** Whether auto-restart is enabled */
  enabled: process.env.OPENCODE_AGENT_MAIL_AUTO_RESTART !== "false",
};

export {
  AGENT_MAIL_URL,
  MAX_INBOX_LIMIT,
  DEFAULT_OPENCODE_MODEL,
  RETRY_CONFIG,
  RECOVERY_CONFIG,
};
