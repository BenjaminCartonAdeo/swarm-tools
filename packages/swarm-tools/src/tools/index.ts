/**
 * The canonical tool registry, assembled from one module per family.
 *
 * Order is significant: it is the order the plugin and MCP server register
 * the tools in.
 */
import { HIVE_TOOLS } from "./hive.js";
import { HIVEMIND_TOOLS } from "./hivemind.js";
import { QUEUE_TOOLS } from "./queue.js";
import { SWARM_MAIL_TOOLS } from "./swarmmail.js";
import { SWARM_COORDINATION_TOOLS } from "./swarm.js";
import type { SwarmToolDefinition } from "./types.js";

export const SWARM_TOOLS: SwarmToolDefinition[] = [
  // Hive - cell/task management
  ...HIVE_TOOLS,
  // Hivemind - semantic memory
  ...HIVEMIND_TOOLS,
  // Swarmmail - agent coordination
  ...SWARM_MAIL_TOOLS,
  // Swarm coordination
  ...SWARM_COORDINATION_TOOLS,
  // Queue management - BullMQ background job processing
  ...QUEUE_TOOLS,
];

export type { SwarmToolDefinition };
