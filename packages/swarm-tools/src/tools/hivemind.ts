/**
 * Hivemind tool definitions — semantic memory.
 */
import type { SwarmToolDefinition } from "./types.js";

export const HIVEMIND_TOOLS: SwarmToolDefinition[] = [
  {
    name: "hivemind_stats",
    label: "Hivemind Stats",
    description: "Get hivemind memory statistics - counts, embeddings, health",
    parameters: {
      type: "object",
      properties: {
        project_key: { type: "string", description: "Override project scope (default: current working directory)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivemind_find",
    label: "Hivemind Find",
    description: "Search memories by semantic similarity or full-text",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query (required)" },
        limit: { type: "number", description: "Max results (default 5)" },
        fts: { type: "boolean", description: "Use full-text search instead of semantic" },
        expand: { type: "boolean", description: "Return expanded context" },
        collection: { type: "string", description: "Filter by collection" },
        decayTier: { type: "string", description: "Filter by decay tier: hot, warm, cold, stale" },
        project_key: { type: "string", description: "Override project scope (default: current working directory)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "hivemind_store",
    label: "Hivemind Store",
    description: "Store a memory with semantic embedding",
    parameters: {
      type: "object",
      properties: {
        information: { type: "string", description: "Information to store (required)" },
        tags: { type: "string", description: "Comma-separated tags" },
        collection: { type: "string", description: "Collection name (default: 'default')" },
        confidence: { type: "number", description: "Confidence score 0-1" },
        extractEntities: { type: "boolean", description: "Extract entities from content" },
        autoTag: { type: "boolean", description: "Auto-tag based on content analysis" },
        autoLink: { type: "boolean", description: "Auto-link to related memories" },
        project_key: { type: "string", description: "Override project scope (default: current working directory)" },
      },
      required: ["information"],
      additionalProperties: false,
    },
  },
  {
    name: "hivemind_get",
    label: "Hivemind Get",
    description: "Retrieve a specific memory by ID",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory ID (required)" },
        project_key: { type: "string", description: "Override project scope (default: current working directory)" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
];
