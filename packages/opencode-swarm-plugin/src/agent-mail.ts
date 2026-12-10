/**
 * Agent Mail Module - MCP client for multi-agent coordination
 *
 * ⚠️ DEPRECATED: This MCP-based implementation is deprecated as of v0.14.0.
 *
 * Use the embedded Swarm Mail implementation instead:
 * - swarmmail_* tools in src/streams/swarm-mail.ts
 * - No external MCP server required
 * - Embedded PGLite with event sourcing
 * - Better error messages and recovery
 *
 * This file remains for backward compatibility and will be removed in v1.0.0.
 * See README.md "Migrating from MCP Agent Mail" section for migration guide.
 *
 * ---
 *
 * This module provides type-safe wrappers around the Agent Mail MCP server.
 * It enforces context-preservation defaults to prevent session exhaustion.
 *
 * CRITICAL CONSTRAINTS:
 * - fetch_inbox ALWAYS uses include_bodies: false
 * - fetch_inbox ALWAYS limits to 5 messages max
 * - Use summarize_thread instead of fetching all messages
 * - Auto-release reservations when tasks complete
 *
 * GRACEFUL DEGRADATION:
 * - If Agent Mail server is not running, tools return helpful error messages
 * - Swarm can still function without Agent Mail (just no coordination)
 *
 * This file is a barrel: the implementation lives in `./agent-mail/`, split
 * by responsibility (config, errors, session, recovery, transport, tools).
 * Every symbol that was exported here stays exported.
 */

// Configuration
export {
  AGENT_MAIL_URL,
  MAX_INBOX_LIMIT,
  RETRY_CONFIG,
  RECOVERY_CONFIG,
  setAgentMailProjectDirectory,
  getAgentMailProjectDirectory,
} from "./agent-mail/config.js";

// Errors
export {
  AgentMailError,
  createAgentMailError,
  AgentMailNotInitializedError,
  FileReservationConflictError,
  RateLimitExceededError,
} from "./agent-mail/errors.js";

// Session state
export type { AgentMailState } from "./agent-mail/types.js";
export {
  requireState,
  setState,
  getState,
  clearState,
  sessionStates,
} from "./agent-mail/session.js";

// Recovery
export {
  resetRecoveryState,
  isServerHealthy,
  isServerFunctional,
  restartServer,
} from "./agent-mail/recovery.js";

// Transport
export {
  resetAgentMailCache,
  resetRateLimiterCache,
  mcpCall,
  mcpCallWithAutoInit,
  isProjectNotFoundError,
  isAgentNotFoundError,
} from "./agent-mail/client.js";

// Tools
export {
  agentmail_send,
  agentmail_inbox,
  agentmail_read_message,
  agentmail_summarize_thread,
  agentmail_ack,
  agentmail_search,
} from "./agent-mail/send.js";
export {
  agentmail_reserve,
  agentmail_release,
} from "./agent-mail/reservations.js";
export {
  agentmail_init,
  agentmail_health,
  agentmail_restart,
} from "./agent-mail/lifecycle.js";
export { agentMailTools } from "./agent-mail/tools.js";
