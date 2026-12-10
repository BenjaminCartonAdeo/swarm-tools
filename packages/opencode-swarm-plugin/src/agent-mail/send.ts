/**
 * Agent Mail tools — send, receive, and mailbox queries
 *
 * All context-preservation defaults are enforced here: inbox bodies are never
 * included and the fetch limit is hard-capped.
 */
import { tool } from "@opencode-ai/plugin";
import { MAX_INBOX_LIMIT } from "./config.js";
import { requireState } from "./session.js";
import {
  checkRateLimit,
  mcpCall,
  recordRateLimitedRequest,
} from "./client.js";
import type { MessageHeader, ThreadSummary } from "./types.js";

/**
 * Send a message to other agents
 */
export const agentmail_send = tool({
  description: "Send message to other agents",
  args: {
    to: tool.schema
      .array(tool.schema.string())
      .describe("Recipient agent names"),
    subject: tool.schema.string().describe("Message subject"),
    body: tool.schema.string().describe("Message body (Markdown)"),
    thread_id: tool.schema
      .string()
      .optional()
      .describe("Thread ID (use bead ID for linking)"),
    importance: tool.schema
      .enum(["low", "normal", "high", "urgent"])
      .optional()
      .describe("Message importance (default: normal)"),
    ack_required: tool.schema
      .boolean()
      .optional()
      .describe("Require acknowledgement (default: false)"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit before sending
    await checkRateLimit(state.agentName, "send");

    await mcpCall("send_message", {
      project_key: state.projectKey,
      sender_name: state.agentName,
      to: args.to,
      subject: args.subject,
      body_md: args.body,
      thread_id: args.thread_id,
      importance: args.importance || "normal",
      ack_required: args.ack_required || false,
    });

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "send");

    return `Message sent to ${args.to.join(", ")}`;
  },
});

/**
 * Fetch inbox (CONTEXT-SAFE: bodies excluded, limit 5)
 */
export const agentmail_inbox = tool({
  description: "Fetch inbox (CONTEXT-SAFE: bodies excluded, limit 5)",
  args: {
    limit: tool.schema
      .number()
      .max(MAX_INBOX_LIMIT)
      .optional()
      .describe(`Max messages (hard cap: ${MAX_INBOX_LIMIT})`),
    urgent_only: tool.schema
      .boolean()
      .optional()
      .describe("Only show urgent messages"),
    since_ts: tool.schema
      .string()
      .optional()
      .describe("Only messages after this ISO-8601 timestamp"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "inbox");

    // CRITICAL: Enforce context-safe defaults
    const limit = Math.min(args.limit || MAX_INBOX_LIMIT, MAX_INBOX_LIMIT);

    const messages = await mcpCall<MessageHeader[]>("fetch_inbox", {
      project_key: state.projectKey,
      agent_name: state.agentName,
      limit,
      include_bodies: false, // MANDATORY - never include bodies
      urgent_only: args.urgent_only || false,
      since_ts: args.since_ts,
    });

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "inbox");

    return JSON.stringify(messages, null, 2);
  },
});

/**
 * Read a single message body by ID
 */
export const agentmail_read_message = tool({
  description: "Fetch ONE message body by ID (use after inbox)",
  args: {
    message_id: tool.schema.number().describe("Message ID from inbox"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "read_message");

    // Mark as read
    await mcpCall("mark_message_read", {
      project_key: state.projectKey,
      agent_name: state.agentName,
      message_id: args.message_id,
    });

    // Fetch with body - fetch more messages to find the requested one
    // Since there's no get_message endpoint, we need to fetch a reasonable batch
    const messages = await mcpCall<MessageHeader[]>("fetch_inbox", {
      project_key: state.projectKey,
      agent_name: state.agentName,
      limit: 50, // Fetch more messages to increase chance of finding the target
      include_bodies: true, // Only for single message fetch
    });

    const message = messages.find((m) => m.id === args.message_id);
    if (!message) {
      return `Message ${args.message_id} not found in recent 50 messages. Try using agentmail_search to locate it.`;
    }

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "read_message");

    return JSON.stringify(message, null, 2);
  },
});

/**
 * Summarize a thread (PREFERRED over fetching all messages)
 */
export const agentmail_summarize_thread = tool({
  description: "Summarize thread (PREFERRED over fetching all messages)",
  args: {
    thread_id: tool.schema.string().describe("Thread ID (usually bead ID)"),
    include_examples: tool.schema
      .boolean()
      .optional()
      .describe("Include up to 3 sample messages"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "summarize_thread");

    const summary = await mcpCall<ThreadSummary>("summarize_thread", {
      project_key: state.projectKey,
      thread_id: args.thread_id,
      include_examples: args.include_examples || false,
      llm_mode: true, // Use LLM for better summaries
    });

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "summarize_thread");

    return JSON.stringify(summary, null, 2);
  },
});

/**
 * Acknowledge a message
 */
export const agentmail_ack = tool({
  description: "Acknowledge a message (for ack_required messages)",
  args: {
    message_id: tool.schema.number().describe("Message ID to acknowledge"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "ack");

    await mcpCall("acknowledge_message", {
      project_key: state.projectKey,
      agent_name: state.agentName,
      message_id: args.message_id,
    });

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "ack");

    return `Acknowledged message ${args.message_id}`;
  },
});

/**
 * Search messages
 */
export const agentmail_search = tool({
  description: "Search messages by keyword (FTS5 syntax supported)",
  args: {
    query: tool.schema
      .string()
      .describe('Search query (e.g., "build plan", plan AND users)'),
    limit: tool.schema
      .number()
      .optional()
      .describe("Max results (default: 20)"),
  },
  async execute(args, ctx) {
    const state = requireState(ctx.sessionID);

    // Check rate limit
    await checkRateLimit(state.agentName, "search");

    const results = await mcpCall<MessageHeader[]>("search_messages", {
      project_key: state.projectKey,
      query: args.query,
      limit: args.limit || 20,
    });

    // Record successful request
    await recordRateLimitedRequest(state.agentName, "search");

    return JSON.stringify(results, null, 2);
  },
});
