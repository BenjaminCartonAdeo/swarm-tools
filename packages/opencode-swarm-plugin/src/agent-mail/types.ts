/**
 * Agent Mail — shared types
 *
 * Wire-level shapes returned by the Agent Mail MCP server, plus the
 * session-state alias re-exported for backward compatibility.
 */
import type { MailSessionState } from "swarm-mail";

/**
 * Agent Mail session state
 * @deprecated Use MailSessionState from streams/events.ts instead
 * This is kept for backward compatibility and re-exported as an alias
 */
export type AgentMailState = MailSessionState;

/** MCP JSON-RPC response */
export interface MCPResponse<T = unknown> {
  jsonrpc: "2.0";
  id: string;
  result?: T;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** Agent registration result */
export interface AgentInfo {
  id: number;
  name: string;
  program: string;
  model: string;
  task_description: string;
  inception_ts: string;
  last_active_ts: string;
  project_id: number;
}

/** Project info */
export interface ProjectInfo {
  id: number;
  slug: string;
  human_key: string;
  created_at: string;
}

/** Message header (no body) */
export interface MessageHeader {
  id: number;
  subject: string;
  from: string;
  created_ts: string;
  importance: string;
  ack_required: boolean;
  thread_id?: string;
  kind?: string;
}

/** File reservation result */
export interface ReservationResult {
  granted: Array<{
    id: number;
    path_pattern: string;
    exclusive: boolean;
    reason: string;
    expires_ts: string;
  }>;
  conflicts: Array<{
    path: string;
    holders: string[];
  }>;
}

/** Thread summary */
export interface ThreadSummary {
  thread_id: string;
  summary: {
    participants: string[];
    key_points: string[];
    action_items: string[];
    total_messages: number;
  };
  examples?: Array<{
    id: number;
    subject: string;
    from: string;
    body_md?: string;
  }>;
}

/** MCP tool result with content wrapper (real Agent Mail format) */
export interface MCPToolResult<T = unknown> {
  content?: Array<{ type: string; text: string }>;
  structuredContent?: T;
  isError?: boolean;
}
