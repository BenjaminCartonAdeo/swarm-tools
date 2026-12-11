/**
 * Swarmmail tool definitions — agent coordination.
 */
import type { SwarmToolDefinition } from "./types.js";

export const SWARM_MAIL_TOOLS: SwarmToolDefinition[] = [
  {
    name: "swarmmail_init",
    label: "Swarmmail Init",
    description: "Initialize swarm mail session for agent coordination",
    parameters: {
      type: "object",
      properties: {
        agent_name: { type: "string", description: "Agent name" },
        project_path: { type: "string", description: "Project path" },
        task_description: { type: "string", description: "Task description" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "swarmmail_inbox",
    label: "Swarmmail Inbox",
    description: "Fetch inbox messages from other agents",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max messages" },
        urgent_only: { type: "boolean", description: "Only urgent messages" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "swarmmail_send",
    label: "Swarmmail Send",
    description: "Send message to other swarm agents",
    parameters: {
      type: "object",
      properties: {
        to: { type: "string", description: "Recipient agent names (JSON array)" },
        subject: { type: "string", description: "Message subject (required)" },
        body: { type: "string", description: "Message body (required)" },
        importance: { type: "string", description: "low, normal, high, urgent" },
        thread_id: { type: "string", description: "Thread ID for replies" },
      },
      required: ["to", "subject", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "swarmmail_reserve",
    label: "Swarmmail Reserve",
    description: "Reserve file paths for exclusive editing",
    parameters: {
      type: "object",
      properties: {
        paths: { type: "string", description: "File paths to reserve (required)" },
        reason: { type: "string", description: "Reservation reason" },
        exclusive: { type: "boolean", description: "Exclusive lock" },
        ttl_seconds: { type: "number", description: "Time-to-live in seconds" },
      },
      required: ["paths"],
      additionalProperties: false,
    },
  },
  {
    name: "swarmmail_release",
    label: "Swarmmail Release",
    description: "Release file reservations",
    parameters: {
      type: "object",
      properties: {
        paths: { type: "string", description: "File paths to release (JSON array)" },
        reservation_ids: { type: "string", description: "Reservation IDs to release (JSON array)" },
      },
      additionalProperties: false,
    },
  },
];
