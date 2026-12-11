/**
 * Hive tool handlers: cell create/query/update/close/start/list.
 *
 * Split out of src/hive.ts during the hive monolith split.
 */
import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import {
  createEvent,
  appendEvent,
  findCellsByPartialId,
  listProjects,
  resolvePartialId,
  syncMemories,
  type Cell as AdapterCell,
  type HiveAdapter,
} from "swarm-mail";
import {
  CellSchema,
  CellCreateArgsSchema,
  CellUpdateArgsSchema,
  CellCloseArgsSchema,
  CellQueryArgsSchema,
  EpicCreateArgsSchema,
  EpicCreateResultSchema,
  type Cell,
  type CellCreateArgs,
  type EpicCreateResult,
} from "../../schemas";
import { safeEmitEvent } from "../../utils/event-utils";
import { HiveError, HiveValidationError } from "../errors.js";
import { getHiveAdapter, formatCellForOutput } from "../adapter.js";
import { ensureHiveDirectory } from "../directory.js";
import { getHiveWorkingDirectory, runGitCommand } from "../working-dir.js";

/**
 * Create a new cell with type-safe validation
 */
export const hive_create = tool({
  description: "Create a new cell in the hive with type-safe validation",
  args: {
    title: tool.schema.string().describe("Cell title"),
    type: tool.schema
      .enum(["bug", "feature", "task", "epic", "chore"])
      .optional()
      .describe("Issue type (default: task)"),
    priority: tool.schema
      .number()
      .min(0)
      .max(3)
      .optional()
      .describe("Priority 0-3 (default: 2)"),
    description: tool.schema.string().optional().describe("Cell description"),
    parent_id: tool.schema
      .string()
      .optional()
      .describe("Parent cell ID for epic children"),
    operation_id: tool.schema
      .string()
      .optional()
      .describe("Optional idempotency key forwarded unchanged"),
  },
  async execute(args, ctx) {
    const validated = CellCreateArgsSchema.parse(args);
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      const cell = await adapter.createCell(projectKey, {
        title: validated.title,
        type: validated.type || "task",
        priority: validated.priority ?? 2,
        description: validated.description,
        parent_id: validated.parent_id,
        ...(validated.operation_id !== undefined
          ? { operation_id: validated.operation_id }
          : {}),
      });

      // Mark dirty for export
      await adapter.markDirty(projectKey, cell.id);

      // Emit cell_created event for observability
      await safeEmitEvent(
        "cell_created",
        {
          cell_id: cell.id,
          title: validated.title,
          description: validated.description,
          issue_type: validated.type || "task",
          priority: validated.priority ?? 2,
          parent_id: validated.parent_id,
        },
        "hive_create",
        projectKey,
      );

      const formatted = formatCellForOutput(cell);
      return JSON.stringify(formatted, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to create cell: ${message}`,
        "hive_create",
      );
    }
  },
});

/**
 * Query cells with filters
 */
export const hive_query = tool({
  description: "Query hive cells with filters (replaces bd list, bd ready, bd wip)",
  args: {
    status: tool.schema
      .enum(["open", "in_progress", "blocked", "closed"])
      .optional()
      .describe("Filter by status"),
    type: tool.schema
      .enum(["bug", "feature", "task", "epic", "chore"])
      .optional()
      .describe("Filter by type"),
    ready: tool.schema
      .boolean()
      .optional()
      .describe("Only show unblocked cells"),
    parent_id: tool.schema
      .string()
      .optional()
      .describe("Filter by parent epic ID (returns children of an epic)"),
    limit: tool.schema
      .number()
      .optional()
      .describe("Max results to return (default: 20)"),
  },
  async execute(args, ctx) {
    const validated = CellQueryArgsSchema.parse(args);
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      let cells: AdapterCell[];

      if (validated.ready) {
        const readyCell = await adapter.getNextReadyCell(projectKey);
        cells = readyCell ? [readyCell] : [];
      } else {
        cells = await adapter.queryCells(projectKey, {
          status: validated.status,
          type: validated.type,
          parent_id: validated.parent_id,
          limit: validated.limit || 20,
        });
      }

      const formatted = cells.map((c) => formatCellForOutput(c));
      return JSON.stringify(formatted, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to query cells: ${message}`,
        "hive_query",
      );
    }
  },
});

/**
 * Update a cell's status or description
 */
export const hive_update = tool({
  description: "Update cell status/description",
  args: {
    id: tool.schema.string().describe("Cell ID or partial hash"),
    status: tool.schema
      .enum(["open", "in_progress", "blocked", "closed"])
      .optional()
      .describe("New status"),
    description: tool.schema.string().optional().describe("New description"),
    priority: tool.schema
      .number()
      .min(0)
      .max(3)
      .optional()
      .describe("New priority"),
  },
  async execute(args, ctx) {
    const validated = CellUpdateArgsSchema.parse(args);
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      // Resolve partial ID to full ID
      const cellId = await resolvePartialId(adapter, projectKey, validated.id) || validated.id;
      
      let cell: AdapterCell;

      // Status changes use changeCellStatus, other fields use updateCell
      if (validated.status) {
        cell = await adapter.changeCellStatus(
          projectKey,
          cellId,
          validated.status,
        );
      }

      // Update other fields if provided
      if (validated.description !== undefined || validated.priority !== undefined) {
        cell = await adapter.updateCell(projectKey, cellId, {
          description: validated.description,
          priority: validated.priority,
        });
      } else if (!validated.status) {
        // No changes requested
        const existingCell = await adapter.getCell(projectKey, cellId);
        if (!existingCell) {
          throw new HiveError(
            `Cell not found: ${validated.id}`,
            "hive_update",
          );
        }
        cell = existingCell;
      }

      await adapter.markDirty(projectKey, cellId);

      // Emit cell_updated event for observability
      const fieldsChanged: string[] = [];
      if (validated.status) fieldsChanged.push("status");
      if (validated.description !== undefined) fieldsChanged.push("description");
      if (validated.priority !== undefined) fieldsChanged.push("priority");

      await safeEmitEvent(
        "cell_updated",
        {
          cell_id: cellId,
          fields_changed: fieldsChanged,
        },
        "hive_update",
        projectKey,
      );

      const formatted = formatCellForOutput(cell!);
      return JSON.stringify(formatted, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      
      // Provide helpful error messages
      if (message.includes("Ambiguous hash")) {
        throw new HiveError(
          `Ambiguous ID '${validated.id}': multiple cells match. Please provide more characters.`,
          "hive_update",
        );
      }
      if (message.includes("Bead not found") || message.includes("Cell not found")) {
        throw new HiveError(
          `No cell found matching ID '${validated.id}'`,
          "hive_update",
        );
      }
      
      throw new HiveError(
        `Failed to update cell: ${message}`,
        "hive_update",
      );
    }
  },
});

/**
 * Close a cell with reason
 */
export const hive_close = tool({
  description: "Close a cell with reason",
  args: {
    id: tool.schema.string().describe("Cell ID or partial hash"),
    reason: tool.schema.string().describe("Completion reason"),
    result: tool.schema.string().optional().describe("Implementation summary - what was actually done (like a PR description)"),
  },
  async execute(args, ctx) {
    const validated = CellCloseArgsSchema.parse(args);
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      // Resolve partial ID to full ID
      const cellId = await resolvePartialId(adapter, projectKey, validated.id) || validated.id;
      
      // Get cell details before closing to check if it's an epic
      const cellBeforeClose = await adapter.getCell(projectKey, cellId);
      const isEpic = cellBeforeClose?.type === "epic";
      
      const cell = await adapter.closeCell(
        projectKey,
        cellId,
        validated.reason,
        validated.result ? { result: validated.result } : undefined,
      );

      await adapter.markDirty(projectKey, cellId);

      // Emit SwarmCompletedEvent if this was an epic
      if (isEpic && cellBeforeClose) {
        try {
          // Query subtasks to gather metrics
          const subtasks = await adapter.queryCells(projectKey, { parent_id: cellId });
          const completedSubtasks = subtasks.filter(st => st.status === "closed");
          const failedSubtasks = subtasks.filter(st => st.status === "blocked");

          // Gather all unique files from DecompositionGeneratedEvent
          let totalFilesTouched: string[] = [];
          try {
            const { readEvents } = await import("swarm-mail");
            const decompositionEvents = await readEvents({
              projectKey,
              types: ["decomposition_generated"],
            }, projectKey);

            const epicDecomp = decompositionEvents.find((e: any) =>
              e.type === "decomposition_generated" && e.epic_id === cellId
            );

            if (epicDecomp) {
              const allFiles = new Set<string>();
              for (const subtask of (epicDecomp as any).subtasks || []) {
                for (const file of subtask.files || []) {
                  allFiles.add(file);
                }
              }
              totalFilesTouched = Array.from(allFiles);
            }
          } catch (error) {
            console.warn("[hive_close] Failed to gather files from decomposition:", error);
          }

          // Calculate total duration from swarm_started to now
          let totalDurationMs = 0;
          try {
            const { readEvents } = await import("swarm-mail");
            const swarmStartedEvents = await readEvents({
              projectKey,
              types: ["swarm_started"],
            }, projectKey);

            const startEvent = swarmStartedEvents.find((e: any) =>
              e.type === "swarm_started" && e.epic_id === cellId
            );

            if (startEvent) {
              totalDurationMs = Date.now() - (startEvent as any).timestamp;
            }
          } catch (error) {
            console.warn("[hive_close] Failed to calculate duration:", error);
          }

          await safeEmitEvent(
            "swarm_completed",
            {
              epic_id: cellId,
              epic_title: cellBeforeClose.title,
              success: failedSubtasks.length === 0,
              total_duration_ms: totalDurationMs,
              subtasks_completed: completedSubtasks.length,
              subtasks_failed: failedSubtasks.length,
              total_files_touched: totalFilesTouched,
            },
            "hive_close",
            projectKey,
          );
          
          // Run validation hook (fire-and-forget)
          // This validates the swarm event stream and emits validation events
          // Don't block on it - validation is for observability, not a gate
          try {
            const { runPostSwarmValidation } = await import("../../swarm-validation.js");
            const { readEvents } = await import("swarm-mail");
            
            // Query events for this swarm
            const swarmEvents = await readEvents({
              projectKey,
              types: [
                "swarm_started",
                "swarm_completed",
                "worker_spawned",
                "subtask_outcome",
                "decomposition_generated",
              ],
            }, projectKey);
            
            // Fire validation asynchronously
            runPostSwarmValidation(
              {
                project_key: projectKey,
                epic_id: cellId,
                swarm_id: cellId, // Use epic ID as swarm ID
                started_at: new Date(),
                emit: async (event) => {
                  // Use the same event emitter
                  // Cast to any to bypass type checking - validation events are defined in swarm-mail
                  await appendEvent(event as any, projectKey);
                },
              },
              swarmEvents
            ).then(result => {
              if (!result.passed) {
                console.warn(`[Validation] Found ${result.issues.length} issues in swarm ${cellId}`);
              }
            }).catch(err => {
              console.error(`[Validation] Failed:`, err);
            });
          } catch (error) {
            // Non-fatal - validation is observability, not critical path
            console.warn("[hive_close] Validation hook failed (non-fatal):", error);
          }
        } catch (error) {
          // Non-fatal - log and continue
          console.warn("[hive_close] Failed to emit SwarmCompletedEvent:", error);
        }
      }

      // Emit cell_closed event for all cells (including epics)
      await safeEmitEvent(
        "cell_closed",
        {
          cell_id: cellId,
          reason: validated.reason,
        },
        "hive_close",
        projectKey,
      );

      return `Closed ${cell.id}: ${validated.reason}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      
      // Provide helpful error messages
      if (message.includes("Ambiguous hash")) {
        throw new HiveError(
          `Ambiguous ID '${validated.id}': multiple cells match. Please provide more characters.`,
          "hive_close",
        );
      }
      if (message.includes("Bead not found") || message.includes("Cell not found")) {
        throw new HiveError(
          `No cell found matching ID '${validated.id}'`,
          "hive_close",
        );
      }
      
      throw new HiveError(
        `Failed to close cell: ${message}`,
        "hive_close",
      );
    }
  },
});

/**
 * Mark a cell as in-progress
 */
export const hive_start = tool({
  description:
    "Mark a cell as in-progress (shortcut for update --status in_progress)",
  args: {
    id: tool.schema.string().describe("Cell ID or partial hash"),
  },
  async execute(args, ctx) {
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      // Resolve partial ID to full ID
      const cellId = await resolvePartialId(adapter, projectKey, args.id) || args.id;
      
      const cell = await adapter.changeCellStatus(
        projectKey,
        cellId,
        "in_progress",
      );

      await adapter.markDirty(projectKey, cellId);

      // Emit cell_status_changed event for observability
      try {
        const event = createEvent("cell_status_changed", {
          project_key: projectKey,
          cell_id: cellId,
          old_status: "open",
          new_status: "in_progress",
        });
        await appendEvent(event, projectKey);
      } catch (error) {
        // Non-fatal - log and continue
        console.warn("[hive_start] Failed to emit cell_status_changed event:", error);
      }

      return `Started: ${cell.id}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      
      // Provide helpful error messages
      if (message.includes("Ambiguous hash")) {
        throw new HiveError(
          `Ambiguous ID '${args.id}': multiple cells match. Please provide more characters.`,
          "hive_start",
        );
      }
      if (message.includes("Bead not found") || message.includes("Cell not found")) {
        throw new HiveError(
          `No cell found matching ID '${args.id}'`,
          "hive_start",
        );
      }
      
      throw new HiveError(
        `Failed to start cell: ${message}`,
        "hive_start",
      );
    }
  },
});

/**
 * Query cells from the hive database with flexible filtering
 */
export const hive_cells = tool({
  description: `Query cells from the hive database with flexible filtering.

USE THIS TOOL TO:
- List all open cells: hive_cells()
- Find cells by status: hive_cells({ status: "in_progress" })
- Find cells by type: hive_cells({ type: "bug" })
- Get a specific cell by partial ID: hive_cells({ id: "mjkmd" })
- Get the next ready (unblocked) cell: hive_cells({ ready: true })
- Get children of an epic: hive_cells({ parent_id: "epic-id" })
- Combine filters: hive_cells({ status: "open", type: "task" })
- Query another project: hive_cells({ project_key: "/home/joel/clawd" })

RETURNS: Array of cells with id, title, status, priority, type, parent_id, created_at, updated_at

PREFER THIS OVER hive_query when you need to:
- See what work is available
- Check status of multiple cells
- Find cells matching criteria
- Look up a cell by partial ID`,
  args: {
    id: tool.schema.string().optional().describe("Partial or full cell ID to look up"),
    status: tool.schema.enum(["open", "in_progress", "blocked", "closed"]).optional().describe("Filter by status"),
    type: tool.schema.enum(["task", "bug", "feature", "epic", "chore"]).optional().describe("Filter by type"),
    parent_id: tool.schema.string().optional().describe("Filter by parent epic ID (returns children of an epic)"),
    ready: tool.schema.boolean().optional().describe("If true, return only the next unblocked cell"),
    limit: tool.schema.number().optional().describe("Max cells to return (default 20)"),
    project_key: tool.schema.string().optional().describe("Override project scope (use hive_projects to list available)"),
  },
  async execute(args, ctx) {
    const currentProjectKey = getHiveWorkingDirectory();
    const effectiveProjectKey = args.project_key || currentProjectKey;
    const adapter = await getHiveAdapter(effectiveProjectKey);

    try {
      let formatted: Record<string, unknown>[];

      // If specific ID requested, find all matching cells (supports partial IDs)
      if (args.id) {
        const matchingCells = await findCellsByPartialId(adapter, effectiveProjectKey, args.id);
        if (matchingCells.length === 0) {
          throw new HiveError(`No cell found matching ID '${args.id}'`, "hive_cells");
        }
        formatted = matchingCells.map(c => formatCellForOutput(c));
      } else if (args.ready) {
        // If ready flag, return next unblocked cell
        const ready = await adapter.getNextReadyCell(effectiveProjectKey);
        if (!ready) {
          formatted = [];
        } else {
          formatted = [formatCellForOutput(ready)];
        }
      } else {
        // Query with filters
        const cells = await adapter.queryCells(effectiveProjectKey, {
          status: args.status,
          type: args.type,
          parent_id: args.parent_id,
          limit: args.limit || 20,
        });
        formatted = cells.map(c => formatCellForOutput(c));
      }

      // Build cross-project hint
      let crossProjectHint = "";
      try {
        const db = await adapter.getDatabase();
        const allProjects = await listProjects(db);
        const otherProjects = allProjects.filter(p => p.project_key !== effectiveProjectKey);
        if (otherProjects.length > 0) {
          const projectList = otherProjects
            .map(p => `${p.project_key} (${p.cell_count})`)
            .join(", ");
          crossProjectHint = `\n---\nOther projects with cells: ${projectList}\nUse project_key param to query them.`;
        }
      } catch {
        // Non-fatal — cross-project hint is nice-to-have
      }

      return JSON.stringify(formatted, null, 2) + crossProjectHint;
    } catch (error) {
      // Re-throw HiveErrors as-is
      if (error instanceof HiveError) {
        throw error;
      }

      const message = error instanceof Error ? error.message : String(error);

      // Provide helpful error messages
      if (message.includes("Bead not found") || message.includes("Cell not found")) {
        throw new HiveError(
          `No cell found matching ID '${args.id || "unknown"}'`,
          "hive_cells",
        );
      }

      throw new HiveError(
        `Failed to query cells: ${message}`,
        "hive_cells",
      );
    }
  },
});
