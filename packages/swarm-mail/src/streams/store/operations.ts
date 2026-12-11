/**
 * Convenience operations built on appendEvent: register an agent, send a
 * message, reserve files.
 *
 * @module streams/store/operations
 */

import type { DatabaseAdapter } from "../../types/database";
import {
  createEvent,
  type AgentRegisteredEvent,
  type MessageSentEvent,
  type FileReservedEvent,
} from "../events";
import { appendEvent } from "./events.js";

/**
 * Register an agent (creates event + updates view)
 *
 * @param projectKey - Project identifier
 * @param agentName - Agent name
 * @param options - Registration options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function registerAgent(
  projectKey: string,
  agentName: string,
  options: {
    program?: string;
    model?: string;
    taskDescription?: string;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<AgentRegisteredEvent & { id: number; sequence: number }> {
  const event = createEvent("agent_registered", {
    project_key: projectKey,
    agent_name: agentName,
    program: options.program || "opencode",
    model: options.model || "unknown",
    task_description: options.taskDescription,
  });

  return appendEvent(event, projectPath, dbOverride) as Promise<
    AgentRegisteredEvent & { id: number; sequence: number }
  >;
}

/**
 * Send a message (creates event + updates view)
 *
 * @param projectKey - Project identifier
 * @param fromAgent - Sender agent name
 * @param toAgents - Recipient agent names
 * @param subject - Message subject
 * @param body - Message body
 * @param options - Message options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function sendMessage(
  projectKey: string,
  fromAgent: string,
  toAgents: string[],
  subject: string,
  body: string,
  options: {
    threadId?: string;
    importance?: "low" | "normal" | "high" | "urgent";
    ackRequired?: boolean;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<MessageSentEvent & { id: number; sequence: number }> {
  const event = createEvent("message_sent", {
    project_key: projectKey,
    from_agent: fromAgent,
    to_agents: toAgents,
    subject,
    body,
    thread_id: options.threadId,
    importance: options.importance || "normal",
    ack_required: options.ackRequired || false,
  });

  return appendEvent(event, projectPath, dbOverride) as Promise<
    MessageSentEvent & { id: number; sequence: number }
  >;
}

/**
 * Reserve files (creates event + updates view)
 *
 * @param projectKey - Project identifier
 * @param agentName - Agent reserving the files
 * @param paths - File paths to reserve
 * @param options - Reservation options
 * @param projectPath - Optional project path for database location
 * @param dbOverride - Optional database adapter for dependency injection
 */
export async function reserveFiles(
  projectKey: string,
  agentName: string,
  paths: string[],
  options: {
    reason?: string;
    exclusive?: boolean;
    ttlSeconds?: number;
    lockHolderIds?: string[];
    epicId?: string;
    beadId?: string;
    isRetry?: boolean;
    conflictAgent?: string;
  } = {},
  projectPath?: string,
  dbOverride?: DatabaseAdapter,
): Promise<FileReservedEvent & { id: number; sequence: number }> {
  const ttlSeconds = options.ttlSeconds || 3600;
  const event = createEvent("file_reserved", {
    project_key: projectKey,
    agent_name: agentName,
    paths,
    reason: options.reason,
    exclusive: options.exclusive ?? true,
    ttl_seconds: ttlSeconds,
    expires_at: Date.now() + ttlSeconds * 1000,
    lock_holder_ids: options.lockHolderIds,
    file_count: paths.length,
    epic_id: options.epicId,
    bead_id: options.beadId,
    is_retry: options.isRetry,
    conflict_agent: options.conflictAgent,
  });

  return appendEvent(event, projectPath, dbOverride) as Promise<
    FileReservedEvent & { id: number; sequence: number }
  >;
}
