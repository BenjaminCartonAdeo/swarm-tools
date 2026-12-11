/**
 * Hive tool definitions — cell/task management.
 */
import type { SwarmToolDefinition } from "./types.js";

export const HIVE_TOOLS: SwarmToolDefinition[] = [
  {
    name: "hive_cells",
    label: "Hive Cells",
    description: "Query cells from hive with filters (status, type, ready, parent_id). Supports cross-project queries via project_key.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter by status: open, in_progress, blocked, closed" },
        type: { type: "string", description: "Filter by type: task, bug, feature, epic, chore" },
        ready: { type: "boolean", description: "Get only unblocked cells" },
        parent_id: { type: "string", description: "Get children of an epic" },
        id: { type: "string", description: "Get specific cell by partial ID" },
        limit: { type: "number", description: "Max results" },
        project_key: { type: "string", description: "Override project scope (use hive_projects to list available)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hive_projects",
    label: "Hive Projects",
    description: "List all projects with hive cells. Shows project_key, cell counts, and which is current.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hive_create",
    label: "Hive Create",
    description: "Create a new cell in the hive",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Cell title (required)" },
        description: { type: "string", description: "Cell description" },
        type: { type: "string", description: "Cell type: task, bug, feature, epic, chore" },
        priority: { type: "number", description: "Priority (lower = higher priority)" },
        parent_id: { type: "string", description: "Parent epic ID" },
        operation_id: { type: "string", description: "Optional idempotency key forwarded unchanged" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "hive_update",
    label: "Hive Update",
    description: "Update cell status or description",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Cell ID (required)" },
        status: { type: "string", description: "New status: open, in_progress, blocked, closed" },
        description: { type: "string", description: "New description" },
        priority: { type: "number", description: "New priority" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "hive_close",
    label: "Hive Close",
    description: "Close a cell with reason",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Cell ID (required)" },
        reason: { type: "string", description: "Closure reason (required)" },
      },
      required: ["id", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "hive_ready",
    label: "Hive Ready",
    description: "Get the next ready (unblocked, highest priority) cell",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hive_query",
    label: "Hive Query",
    description: "Query hive cells with filters (same as hive_cells)",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter by status: open, in_progress, blocked, closed" },
        type: { type: "string", description: "Filter by type: task, bug, feature, epic, chore" },
        ready: { type: "boolean", description: "Get only unblocked cells" },
        parent_id: { type: "string", description: "Get children of an epic" },
        limit: { type: "number", description: "Max results" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hive_create_epic",
    label: "Hive Create Epic",
    description: "Create epic with subtasks atomically",
    parameters: {
      type: "object",
      properties: {
        epic_title: { type: "string", description: "Epic title (required)" },
        epic_description: { type: "string", description: "Epic description" },
        subtasks: { type: "string", description: "JSON array of subtasks [{title, files?, priority?}]" },
        strategy: { type: "string", description: "Decomposition strategy: file-based, feature-based, risk-based" },
      },
      required: ["epic_title", "subtasks"],
      additionalProperties: false,
    },
  },
];
