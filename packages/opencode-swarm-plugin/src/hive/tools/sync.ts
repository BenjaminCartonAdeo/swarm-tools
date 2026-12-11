/**
 * Hive tool handlers: sync, projects, thread links and session tracking.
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
import {
  FlushManager,
  getSwarmMailLibSQL,
} from "swarm-mail";
import { join } from "node:path";

/**
 * List all projects with hive cells
 */
export const hive_projects = tool({
  description: "List all projects with hive cells. Shows project_key and cell counts across the entire swarm database.",
  args: {},
  async execute(args, ctx) {
    const currentProjectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(currentProjectKey);

    try {
      const db = await adapter.getDatabase();
      const projects = await listProjects(db);

      const result = projects.map(p => ({
        project_key: p.project_key,
        cell_count: p.cell_count,
        is_current: p.project_key === currentProjectKey,
      }));

      return JSON.stringify(result, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to list projects: ${message}`,
        "hive_projects",
      );
    }
  },
});

/**
 * Sync hive to git and push
 */
export const hive_sync = tool({
  description: "Sync hive to git and push (MANDATORY at session end)",
  args: {
    auto_pull: tool.schema
      .boolean()
      .optional()
      .describe("Pull before sync (default: true)"),
    push: tool.schema
      .boolean()
      .optional()
      .describe("Push after sync (default: true)"),
  },
  async execute(args, ctx) {
    const autoPull = args.auto_pull ?? true;
    const push = args.push ?? true;
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);
    const TIMEOUT_MS = 30000; // 30 seconds

    /**
     * Helper to run a command with timeout
     */
    const withTimeout = async <T>(
      promise: Promise<T>,
      timeoutMs: number,
      operation: string,
    ): Promise<T> => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(
          () =>
            reject(
              new HiveError(
                `Operation timed out after ${timeoutMs}ms`,
                operation,
              ),
            ),
          timeoutMs,
        );
      });

      try {
        return await Promise.race([promise, timeoutPromise]);
      } finally {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
      }
    };

    // 1. Ensure .hive directory exists before writing
    ensureHiveDirectory(projectKey);

    // 2. Flush cells to JSONL using FlushManager
    const flushManager = new FlushManager({
      adapter,
      projectKey,
      outputPath: `${projectKey}/.hive/issues.jsonl`,
    });

    const flushResult = await withTimeout(
      flushManager.flush(),
      TIMEOUT_MS,
      "flush hive",
    );

    // 2b. Sync memories to JSONL
    const swarmMail = await getSwarmMailLibSQL(projectKey);
    const db = await swarmMail.getDatabase();
    const hivePath = join(projectKey, ".hive");
    let memoriesSynced = 0;
    try {
      const memoryResult = await syncMemories(db, hivePath);
      memoriesSynced = memoryResult.exported;
    } catch (err) {
      // Memory sync is optional - don't fail if it errors
      console.warn("[hive_sync] Memory sync warning:", err);
    }

    if (flushResult.cellsExported === 0 && memoriesSynced === 0) {
      return "No cells or memories to sync";
    }

    // 3. Check if there are changes to commit
    const hiveStatusResult = await runGitCommand([
      "status",
      "--porcelain",
      ".hive/",
    ]);
    const hasChanges = hiveStatusResult.stdout.trim() !== "";

    if (hasChanges) {
      // 4. Stage .hive changes
      const addResult = await runGitCommand(["add", ".hive/"]);
      if (addResult.exitCode !== 0) {
        throw new HiveError(
          `Failed to stage hive: ${addResult.stderr}`,
          "git add .hive/",
          addResult.exitCode,
        );
      }

      // 5. Commit
      const commitResult = await withTimeout(
        runGitCommand(["commit", "-m", "chore: sync hive"]),
        TIMEOUT_MS,
        "git commit",
      );
      if (
        commitResult.exitCode !== 0 &&
        !commitResult.stdout.includes("nothing to commit")
      ) {
        throw new HiveError(
          `Failed to commit hive: ${commitResult.stderr}`,
          "git commit",
          commitResult.exitCode,
        );
      }
    }

    // 6. Pull if requested (check if remote exists first)
    if (autoPull) {
      const remoteCheckResult = await runGitCommand(["remote"]);
      const hasRemote = remoteCheckResult.stdout.trim() !== "";

      if (hasRemote) {
        // Check for unstaged changes that would block pull --rebase
        const statusResult = await runGitCommand(["status", "--porcelain"]);
        const hasUnstagedChanges = statusResult.stdout.trim() !== "";
        let didStash = false;

        if (hasUnstagedChanges) {
          // Stash all changes (including untracked) before pull
          const stashResult = await runGitCommand(["stash", "push", "-u", "-m", "hive_sync: auto-stash before pull"]);
          if (stashResult.exitCode === 0) {
            didStash = true;
          }
          // If stash fails (e.g., nothing to stash), continue anyway
        }

        try {
          const pullResult = await withTimeout(
            runGitCommand(["pull", "--rebase"]),
            TIMEOUT_MS,
            "git pull --rebase",
          );

          if (pullResult.exitCode !== 0) {
            throw new HiveError(
              `Failed to pull: ${pullResult.stderr}`,
              "git pull --rebase",
              pullResult.exitCode,
            );
          }
        } finally {
          // Pop stash if we stashed
          if (didStash) {
            const popResult = await runGitCommand(["stash", "pop"]);
            if (popResult.exitCode !== 0) {
              // Stash pop failed - likely a conflict. Log warning but don't fail sync.
              console.warn(`[hive_sync] Warning: stash pop failed. Your changes are in 'git stash list'. Error: ${popResult.stderr}`);
            }
          }
        }
      }
    }

    // 7. Push (check if remote exists first)
    const remoteCheckResult = await runGitCommand(["remote"]);
    const hasRemote = remoteCheckResult.stdout.trim() !== "";

    let pushSuccess = false;
    if (push && hasRemote) {
      const pushResult = await withTimeout(
        runGitCommand(["push"]),
        TIMEOUT_MS,
        "git push",
      );
      if (pushResult.exitCode !== 0) {
        throw new HiveError(
          `Failed to push: ${pushResult.stderr}`,
          "git push",
          pushResult.exitCode,
        );
      }
      pushSuccess = true;
    }

    // Emit hive_synced event for observability
    try {
      const event = createEvent("hive_synced", {
        project_key: projectKey,
        cells_synced: flushResult.cellsExported,
        push_success: pushSuccess,
      });
      await appendEvent(event, projectKey);
    } catch (error) {
      // Non-fatal - log and continue
      console.warn("[hive_sync] Failed to emit hive_synced event:", error);
    }

    if (!hasRemote) {
      return "Hive synced successfully (no remote configured)";
    }
    if (!push) {
      return "Hive synced successfully (push disabled)";
    }
    return "Hive synced and pushed successfully";
  },
});

/**
 * Link a cell to an Agent Mail thread
 */
export const hive_link_thread = tool({
  description: "Add metadata linking cell to Agent Mail thread",
  args: {
    bead_id: tool.schema.string().describe("Cell ID"),
    thread_id: tool.schema.string().describe("Agent Mail thread ID"),
  },
  async execute(args, ctx) {
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      const cell = await adapter.getCell(projectKey, args.bead_id);

      if (!cell) {
        throw new HiveError(
          `Cell not found: ${args.bead_id}`,
          "hive_link_thread",
        );
      }

      const existingDesc = cell.description || "";
      const threadMarker = `[thread:${args.thread_id}]`;

      if (existingDesc.includes(threadMarker)) {
        return `Cell ${args.bead_id} already linked to thread ${args.thread_id}`;
      }

      const newDesc = existingDesc
        ? `${existingDesc}\n\n${threadMarker}`
        : threadMarker;

      await adapter.updateCell(projectKey, args.bead_id, {
        description: newDesc,
      });

      await adapter.markDirty(projectKey, args.bead_id);

      return `Linked cell ${args.bead_id} to thread ${args.thread_id}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to link thread: ${message}`,
        "hive_link_thread",
      );
    }
  },
});

/**
 * Start a work session
 * 
 * Shows previous session's handoff notes if available.
 * Inspired by Chainlink's session management pattern.
 * Credit: @dollspace-gay (https://github.com/dollspace-gay/chainlink)
 */
export const hive_session_start = tool({
  description: "Start a new work session (shows previous handoff notes)",
  args: {
    active_cell_id: tool.schema
      .string()
      .optional()
      .describe("ID of cell being worked on"),
  },
  async execute(args, ctx) {
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      const session = await adapter.startSession(projectKey, {
        active_cell_id: args.active_cell_id,
      });

      return JSON.stringify({
        session_id: session.id,
        started_at: new Date(session.started_at).toISOString(),
        active_cell_id: session.active_cell_id,
        previous_handoff_notes: session.previous_handoff_notes,
      }, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to start session: ${message}`,
        "hive_session_start",
      );
    }
  },
});

/**
 * End the current work session
 * 
 * Optionally save handoff notes for next session.
 */
export const hive_session_end = tool({
  description: "End current session with optional handoff notes for next session",
  args: {
    handoff_notes: tool.schema
      .string()
      .optional()
      .describe("Notes for next session (e.g., 'Completed X. Next: do Y')"),
  },
  async execute(args, ctx) {
    const projectKey = getHiveWorkingDirectory();
    const adapter = await getHiveAdapter(projectKey);

    try {
      // Get current session
      const currentSession = await adapter.getCurrentSession(projectKey);

      if (!currentSession) {
        throw new HiveError(
          "No active session to end",
          "hive_session_end",
        );
      }

      // End session
      const endedSession = await adapter.endSession(
        projectKey,
        currentSession.id,
        {
          handoff_notes: args.handoff_notes,
        },
      );

      const duration = endedSession.ended_at! - endedSession.started_at;

      return JSON.stringify({
        session_id: endedSession.id,
        started_at: new Date(endedSession.started_at).toISOString(),
        ended_at: new Date(endedSession.ended_at!).toISOString(),
        duration_ms: duration,
        handoff_notes: endedSession.handoff_notes,
      }, null, 2);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new HiveError(
        `Failed to end session: ${message}`,
        "hive_session_end",
      );
    }
  },
});
