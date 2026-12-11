/**
 * Hive tool handlers: epic creation and readiness.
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
  FlushManager,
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
import { getHiveWorkingDirectory } from "../working-dir.js";
import { getHiveAdapter, formatCellForOutput } from "../adapter.js";
import { ensureHiveDirectory } from "../directory.js";
import { runGitCommand } from "../working-dir.js";

/**
 * Create an epic with subtasks in one atomic operation
 */
export const hive_create_epic = tool({
  description: "Create epic with subtasks atomically. REQUIRED: epic_title, subtasks (array with {title, files?}). Use after swarm_validate_decomposition confirms your decomposition is valid. Each subtask should list files it will modify to enable parallel work without conflicts.",
  args: {
    epic_title: tool.schema.string().describe("Epic title (e.g., 'Implement user auth')"),
    epic_description: tool.schema
      .string()
      .optional()
      .describe("Epic description"),
    epic_id: tool.schema
      .string()
      .optional()
      .describe("Custom ID for the epic (e.g., 'phase-0')"),
    subtasks: tool.schema
      .array(
        tool.schema.object({
          title: tool.schema.string(),
          priority: tool.schema.number().min(0).max(3).optional(),
          files: tool.schema.array(tool.schema.string()).optional(),
          id_suffix: tool.schema
            .string()
            .optional()
            .describe(
              "Custom ID suffix (e.g., 'e2e-test' becomes 'phase-0.e2e-test')",
            ),
        }),
      )
      .describe("Subtasks to create under the epic"),
    strategy: tool.schema
      .enum(["file-based", "feature-based", "risk-based"])
      .optional()
      .describe("Decomposition strategy used (default: feature-based)"),
    task: tool.schema
      .string()
      .optional()
      .describe("Original task description that was decomposed"),
    project_key: tool.schema
      .string()
      .optional()
      .describe("Project path for event emission"),
    recovery_context: tool.schema
      .object({
        shared_context: tool.schema.string().optional(),
        skills_to_load: tool.schema.array(tool.schema.string()).optional(),
        coordinator_notes: tool.schema.string().optional(),
      })
      .optional()
      .describe("Recovery context from checkpoint compaction"),
  },
  async execute(args, ctx) {
    // Validate required parameters with helpful error messages
    const missing: string[] = [];
    if (!args.epic_title) missing.push("epic_title");
    if (!args.subtasks || args.subtasks.length === 0) missing.push("subtasks (array of subtask objects)");

    if (missing.length > 0) {
      return JSON.stringify({
        success: false,
        error: `Missing required parameters: ${missing.join(", ")}`,
        hint: "hive_create_epic creates an epic with subtasks atomically.",
        example: {
          epic_title: "Implement user authentication",
          epic_description: "Add login, logout, and session management",
          subtasks: [
            { title: "Create auth service", files: ["src/auth/service.ts"] },
            { title: "Add login endpoint", files: ["src/api/login.ts"] },
            { title: "Add session middleware", files: ["src/middleware/session.ts"] },
          ],
        },
        tip: "Each subtask should have a title and optionally files it will modify. This helps with file reservation and parallel execution.",
      }, null, 2);
    }

    const validated = EpicCreateArgsSchema.parse(args);
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);
    const created: AdapterCell[] = [];

    try {
      // 1. Create epic
      const epic = await adapter.createCell(projectKey, {
        title: validated.epic_title,
        type: "epic",
        priority: 1,
        description: validated.epic_description,
      });
      await adapter.markDirty(projectKey, epic.id);
      created.push(epic);

      // 2. Create subtasks
      for (const subtask of validated.subtasks) {
        const subtaskCell = await adapter.createCell(projectKey, {
          title: subtask.title,
          type: "task",
          priority: subtask.priority ?? 2,
          parent_id: epic.id,
          description: subtask.description,
        });
        await adapter.markDirty(projectKey, subtaskCell.id);
        created.push(subtaskCell);
      }

      const result: EpicCreateResult = {
        success: true,
        epic: formatCellForOutput(epic) as Cell,
        subtasks: created.slice(1).map((c) => formatCellForOutput(c) as Cell),
      };

      // Emit epic_created event for observability
      const effectiveProjectKey = args.project_key || projectKey;
      await safeEmitEvent(
        "epic_created",
        {
          epic_id: epic.id,
          title: validated.epic_title,
          description: validated.epic_description,
          subtask_count: validated.subtasks.length,
          subtask_ids: created.slice(1).map(c => c.id),
        },
        "hive_create_epic",
        effectiveProjectKey,
      );

      // Emit DecompositionGeneratedEvent for learning system
      // Always emit using projectKey (from getHiveWorkingDirectory), not args.project_key
      // This fixes the bug where events weren't emitted when callers didn't pass project_key
      await safeEmitEvent(
        "decomposition_generated",
        {
          epic_id: epic.id,
          task: args.task || validated.epic_title,
          context: validated.epic_description,
          strategy: args.strategy || "feature-based",
          epic_title: validated.epic_title,
          subtasks: validated.subtasks.map((st) => ({
            title: st.title,
            files: st.files || [],
            priority: st.priority,
          })),
          recovery_context: args.recovery_context,
        },
        "hive_create_epic",
        effectiveProjectKey,
      );

      // Emit SwarmStartedEvent for orchestration lifecycle tracking
      const totalFiles = validated.subtasks.reduce(
        (count, st) => count + (st.files?.length || 0),
        0,
      );
      await safeEmitEvent(
        "swarm_started",
        {
          epic_id: epic.id,
          epic_title: validated.epic_title,
          strategy: args.strategy || "feature-based",
          subtask_count: validated.subtasks.length,
          total_files: totalFiles,
          coordinator_agent: "coordinator", // Default coordinator name
        },
        "hive_create_epic",
        effectiveProjectKey,
      );

      // Capture decomposition_complete event for eval scoring
      try {
        const { captureCoordinatorEvent } = await import("../../eval-capture.js");
        
        // Build files_per_subtask map (indexed by subtask index)
        const filesPerSubtask: Record<number, string[]> = {};
        validated.subtasks.forEach((subtask, index) => {
          if (subtask.files && subtask.files.length > 0) {
            filesPerSubtask[index] = subtask.files;
          }
        });

          captureCoordinatorEvent({
            session_id: ctx.sessionID || "unknown",
            epic_id: epic.id,
            timestamp: new Date().toISOString(),
            event_type: "DECISION",
            decision_type: "decomposition_complete",
            payload: {
              subtask_count: validated.subtasks.length,
              strategy_used: args.strategy || "feature-based",
              files_per_subtask: filesPerSubtask,
              epic_title: validated.epic_title,
              task: args.task,
            },
          });
      } catch (error) {
        // Non-fatal - log and continue
        console.warn(
          "[hive_create_epic] Failed to capture decomposition_complete event:",
          error,
        );
      }

      // Sync cells to JSONL so spawned workers can see them immediately
      try {
        ensureHiveDirectory(projectKey);
        const flushManager = new FlushManager({
          adapter,
          projectKey,
          outputPath: `${projectKey}/.hive/issues.jsonl`,
        });
        await flushManager.flush();
      } catch (error) {
        // Non-fatal - log and continue
        console.warn(
          "[hive_create_epic] Failed to sync to JSONL:",
          error,
        );
      }

      return JSON.stringify(result, null, 2);
    } catch (error) {
      // Partial failure - rollback via deleteCell
      const rollbackErrors: string[] = [];

      for (const cell of created) {
        try {
          await adapter.deleteCell(projectKey, cell.id, {
            reason: "Rollback partial epic",
          });
        } catch (rollbackError) {
          const errMsg =
            rollbackError instanceof Error
              ? rollbackError.message
              : String(rollbackError);
          console.error(`Failed to rollback cell ${cell.id}:`, rollbackError);
          rollbackErrors.push(`${cell.id}: ${errMsg}`);
        }
      }

      const errorMsg = error instanceof Error ? error.message : String(error);
      let rollbackInfo = `\n\nRolled back ${created.length - rollbackErrors.length} cell(s)`;

      if (rollbackErrors.length > 0) {
        rollbackInfo += `\n\nRollback failures (${rollbackErrors.length}):\n${rollbackErrors.join("\n")}`;
      }

      throw new HiveError(
        `Epic creation failed: ${errorMsg}${rollbackInfo}`,
        "hive_create_epic",
        1,
      );
    }
  },
});

/**
 * Get the next ready cell
 */
export const hive_ready = tool({
  description: "Get the next ready cell (unblocked, highest priority)",
  args: {},
  async execute(args, ctx) {
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      const cell = await adapter.getNextReadyCell(projectKey);

      if (!cell) {
        return "No ready cells";
      }

      const formatted = formatCellForOutput(cell);
      return JSON.stringify(formatted, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to get ready cells: ${message}`,
        "hive_ready",
      );
    }
  },
});
