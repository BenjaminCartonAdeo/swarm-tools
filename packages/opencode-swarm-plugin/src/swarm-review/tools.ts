/**
 * Swarm Review — tool definitions
 */
import { tool } from "@opencode-ai/plugin";
import { z } from "zod";
import { sendSwarmMessage } from "swarm-mail";
import { captureCoordinatorEvent } from "../eval-capture.js";
import { traceReviewDecision } from "../decision-trace-integration.js";
import type { DependencyInfo, DownstreamTask, ReviewIssue } from "./types.js";
import { generateReviewPrompt } from "./prompt.js";
import {
  MAX_REVIEW_ATTEMPTS,
  clearAllAttempts,
  clearAttempts,
  getReviewStatus,
  getRemainingAttempts,
  incrementAttempt,
  markReviewApproved,
} from "./gate.js";
import {
  buildReviewDiff,
  getCellDependencies,
  getHiveAdapterSafe,
  resolveReviewProjectKey,
} from "./context.js";
import { executeKeyedReviewFeedback } from "./feedback.js";

/**
 * Generate a review prompt for a completed subtask
 *
 * Fetches epic and task details, gets the git diff, and generates
 * a comprehensive review prompt.
 */
export const swarm_review = tool({
  description:
    "Generate a review prompt for a completed subtask. Includes epic context, dependencies, and diff.",
  args: {
    project_key: z
      .string()
      .optional()
      .describe("Project path (defaults to the session project directory)"),
    epic_id: z.string().describe("Epic cell ID"),
    task_id: z.string().describe("Subtask cell ID to review"),
    files_touched: z
      .array(z.string())
      .optional()
      .describe("Files modified (will get diff for these)"),
  },
  async execute(args): Promise<string> {
    const projectKey = resolveReviewProjectKey(args.project_key);
    let epicTitle = args.epic_id;
    let epicDescription: string | undefined;
    let taskTitle = args.task_id;
    let taskDescription: string | undefined;
    let completedDependencies: DependencyInfo[] = [];
    let downstreamTasks: DownstreamTask[] = [];

    // Try to get cell details from HiveAdapter
    const adapter = await getHiveAdapterSafe(projectKey);
    if (adapter) {
      try {
        // Get epic details
        const epic = await adapter.getCell(projectKey, args.epic_id);
        if (epic) {
          epicTitle = epic.title || epicTitle;
          epicDescription = epic.description ?? undefined;
        }

        // Get task details
        const task = await adapter.getCell(projectKey, args.task_id);
        if (task) {
          taskTitle = task.title || taskTitle;
          taskDescription = task.description ?? undefined;
        }

        // Get dependencies
        const deps = await getCellDependencies(
          adapter,
          projectKey,
          args.task_id,
          args.epic_id
        );
        completedDependencies = deps.completed;
        downstreamTasks = deps.downstream;
      } catch {
        // Continue with defaults if adapter fails
      }
    }

    // Get git diff for files
    const diff = await buildReviewDiff(
      projectKey,
      args.files_touched || []
    );

    // Generate the review prompt
    const reviewPrompt = generateReviewPrompt({
      epic_id: args.epic_id,
      epic_title: epicTitle,
      epic_description: epicDescription,
      task_id: args.task_id,
      task_title: taskTitle,
      task_description: taskDescription,
      files_touched: args.files_touched || [],
      diff: diff || "(no diff available)",
      completed_dependencies:
        completedDependencies.length > 0 ? completedDependencies : undefined,
      downstream_tasks:
        downstreamTasks.length > 0 ? downstreamTasks : undefined,
    });

    // Emit ReviewStartedEvent at most once per (epic_id, bead_id, attempt).
    // Internal review re-checks reuse the same scope/attempt and must not
    // duplicate the event; a real retry gets a new attempt and emits again.
    try {
      const { createEvent, appendEvent, getSwarmMailDatabaseAdapter } = await import("swarm-mail");
      const attempt = getReviewStatus(args.task_id).attempt_count + 1;
      const db = await getSwarmMailDatabaseAdapter();
      const existing = await db.query<{ id: number }>(
        `SELECT id FROM events
         WHERE type = 'review_started'
           AND project_key = $1
           AND json_extract(data, '$.epic_id') = $2
           AND json_extract(data, '$.bead_id') = $3
           AND json_extract(data, '$.attempt') = $4
         LIMIT 1`,
        [projectKey, args.epic_id, args.task_id, attempt]
      );
      if (existing.rows.length === 0) {
        const reviewStartedEvent = createEvent("review_started", {
          project_key: projectKey,
          epic_id: args.epic_id,
          bead_id: args.task_id,
          attempt,
          operation_id: `review_started:${args.epic_id}:${args.task_id}:${attempt}`,
        });
        await appendEvent(reviewStartedEvent, projectKey);
      }
    } catch (error) {
      // Non-fatal - log and continue
      console.warn("[swarm_review] Failed to emit ReviewStartedEvent:", error);
    }

    return JSON.stringify(
      {
        review_prompt: reviewPrompt,
        context: {
          epic_id: args.epic_id,
          epic_title: epicTitle,
          task_id: args.task_id,
          task_title: taskTitle,
          files_touched: args.files_touched || [],
          completed_dependencies: completedDependencies.length,
          downstream_tasks: downstreamTasks.length,
          remaining_attempts: getRemainingAttempts(args.task_id),
        },
      },
      null,
      2
    );
  },
});

/**
 * Send review feedback to a worker
 *
 * Tracks review attempts and fails the task after 3 rejections.
 */
export const swarm_review_feedback = tool({
  description:
    "Send review feedback to a worker. Tracks attempts (max 3). Fails task after 3 rejections.",
  args: {
    project_key: z
      .string()
      .optional()
      .describe("Project path (defaults to the session project directory)"),
    task_id: z.string().describe("Subtask cell ID"),
    worker_id: z.string().describe("Worker agent name"),
    status: z.enum(["approved", "needs_changes"]).describe("Review status"),
    summary: z.string().optional().describe("Review summary"),
    issues: z
      .string()
      .optional()
      .describe("JSON array of ReviewIssue objects (for needs_changes)"),
    operation_id: z
      .string()
      .optional()
      .describe("Optional idempotency key forwarded unchanged"),
  },
  async execute(args, _ctx): Promise<string> {
    const projectKey = resolveReviewProjectKey(args.project_key);
    // Parse issues if provided
    let parsedIssues: ReviewIssue[] = [];
    if (args.issues) {
      try {
        parsedIssues = JSON.parse(args.issues);
      } catch {
        return JSON.stringify(
          {
            success: false,
            error: "Failed to parse issues JSON",
          },
          null,
          2
        );
      }
    }

    // Validate: needs_changes requires issues
    if (args.status === "needs_changes" && parsedIssues.length === 0) {
      return JSON.stringify(
        {
          success: false,
          error: "needs_changes status requires at least one issue",
        },
        null,
        2
      );
    }

    // Extract epic ID for thread
    const epicId = args.task_id.includes(".")
      ? args.task_id.split(".")[0]
      : args.task_id;

    if (args.operation_id) {
      return executeKeyedReviewFeedback(
        { ...args, project_key: projectKey, operation_id: args.operation_id },
        parsedIssues,
        epicId,
        _ctx.sessionID || "unknown",
      );
    }

    if (args.status === "approved") {
      // Mark as approved and clear attempts
      markReviewApproved(args.task_id);

      // Capture review approval decision (legacy eval capture)
      try {
        captureCoordinatorEvent({
          session_id: _ctx.sessionID || "unknown",
          epic_id: epicId,
          timestamp: new Date().toISOString(),
          event_type: "DECISION",
          decision_type: "review_completed",
          payload: {
            task_id: args.task_id,
            status: "approved",
            retry_count: 0,
          },
        });
      } catch (error) {
        // Non-fatal - don't block approval if capture fails
        console.warn("[swarm_review_feedback] Failed to capture review_completed:", error);
      }

      // Capture decision trace (new context graph architecture)
      try {
        await traceReviewDecision({
          projectKey: projectKey,
          agentName: "coordinator",
          epicId: epicId,
          beadId: args.task_id,
          workerId: args.worker_id,
          status: "approved",
          summary: args.summary,
          attemptNumber: 1,
          remainingAttempts: MAX_REVIEW_ATTEMPTS,
          rationale: args.summary || "Review approved",
        });
      } catch (error) {
        // Non-fatal - don't block approval if trace fails
        console.warn("[swarm_review_feedback] Failed to trace review_decision:", error);
      }

      // Emit ReviewCompletedEvent for lifecycle tracking
      try {
        const { createEvent, appendEvent } = await import("swarm-mail");
        const attempt = getReviewStatus(args.task_id).attempt_count || 1;
        const reviewCompletedEvent = createEvent("review_completed", {
          project_key: projectKey,
          epic_id: epicId,
          bead_id: args.task_id,
          status: "approved",
          attempt,
        });
        await appendEvent(reviewCompletedEvent, projectKey);
      } catch (error) {
        // Non-fatal - log and continue
        console.warn("[swarm_review_feedback] Failed to emit ReviewCompletedEvent:", error);
      }

      // Send approval message
      await sendSwarmMessage({
        projectPath: projectKey,
        fromAgent: "coordinator",
        toAgents: [args.worker_id],
        subject: `APPROVED: ${args.task_id}`,
        body: `## Review Approved ✓

${args.summary || "Your work has been approved."}

You may now complete the task with \`swarm_complete\`.`,
        threadId: epicId,
        importance: "normal",
      });

      return JSON.stringify(
        {
          success: true,
          status: "approved",
          task_id: args.task_id,
          message: "Review approved. Worker can now complete the task.",
        },
        null,
        2
      );
    }

    // Handle needs_changes
    const attemptNumber = incrementAttempt(args.task_id);
    const remaining = MAX_REVIEW_ATTEMPTS - attemptNumber;

    // Capture review rejection decision (legacy eval capture)
    try {
      captureCoordinatorEvent({
        session_id: _ctx.sessionID || "unknown",
        epic_id: epicId,
        timestamp: new Date().toISOString(),
        event_type: "DECISION",
        decision_type: "review_completed",
        payload: {
          task_id: args.task_id,
          status: "needs_changes",
          retry_count: attemptNumber,
          remaining_attempts: remaining,
          issues_count: parsedIssues.length,
        },
      });
    } catch (error) {
      // Non-fatal - don't block feedback if capture fails
      console.warn("[swarm_review_feedback] Failed to capture review_completed:", error);
    }

    // Capture decision trace (new context graph architecture)
    try {
      await traceReviewDecision({
        projectKey: projectKey,
        agentName: "coordinator",
        epicId: epicId,
        beadId: args.task_id,
        workerId: args.worker_id,
        status: "needs_changes",
        summary: args.summary,
        issues: parsedIssues,
        attemptNumber,
        remainingAttempts: remaining,
        rationale: args.summary || `Review rejected: ${parsedIssues.length} issue(s) found`,
      });
    } catch (error) {
      // Non-fatal - don't block feedback if trace fails
      console.warn("[swarm_review_feedback] Failed to trace review_decision:", error);
    }

    // Emit ReviewCompletedEvent for lifecycle tracking
    try {
      const { createEvent, appendEvent } = await import("swarm-mail");
      const status = remaining <= 0 ? "blocked" : "needs_changes";
      const reviewCompletedEvent = createEvent("review_completed", {
        project_key: projectKey,
        epic_id: epicId,
        bead_id: args.task_id,
        status,
        attempt: attemptNumber,
      });
      await appendEvent(reviewCompletedEvent, projectKey);
    } catch (error) {
      // Non-fatal - log and continue
      console.warn("[swarm_review_feedback] Failed to emit ReviewCompletedEvent:", error);
    }

    // Check if task should fail
    if (remaining <= 0) {
      // Mark task as blocked using HiveAdapter
      const adapter = await getHiveAdapterSafe(projectKey);
      if (adapter) {
        try {
          await adapter.changeCellStatus(projectKey, args.task_id, "blocked");
        } catch {
          // Continue even if status update fails
        }
      }

      // NO sendSwarmMessage - worker is dead, can't read it
      // Coordinator handles retry or escalation

      return JSON.stringify(
        {
          success: true,
          status: "needs_changes",
          task_failed: true,
          task_id: args.task_id,
          attempt: attemptNumber,
          remaining_attempts: 0,
          message: `Task failed after ${MAX_REVIEW_ATTEMPTS} review attempts`,
        },
        null,
        2
      );
    }

    // NO sendSwarmMessage for needs_changes - worker is dead
    // Instead, return retry_context for coordinator to use with swarm_spawn_retry

    return JSON.stringify(
      {
        success: true,
        status: "needs_changes",
        task_id: args.task_id,
        attempt: attemptNumber,
        remaining_attempts: remaining,
        issues: parsedIssues,
        message: `Review feedback ready. ${remaining} attempt(s) remaining.`,
        retry_context: {
          task_id: args.task_id,
          attempt: attemptNumber,
          max_attempts: MAX_REVIEW_ATTEMPTS,
          issues: parsedIssues,
          next_action: "Use swarm_spawn_retry to spawn new worker with these issues",
        },
      },
      null,
      2
    );
  },
});

export const swarm_revoke_attempts = tool({
  description: "Revoke review attempts for a task (reset attempt counter). Use after partial success or to allow re-review.",
  args: {
    task_id: tool.schema.string().describe("Task ID to reset attempts for"),
  },
  async execute(args) {
    clearAttempts(args.task_id);
    return JSON.stringify({ success: true, task_id: args.task_id, message: "Attempts revoked" }, null, 2);
  },
});

export const swarm_reset = tool({
  description: "Reset swarm mission state: clear review attempts and in-memory attempt tracking. Use to recover from blocked missions.",
  args: {},
  async execute() {
    clearAllAttempts();
    return JSON.stringify({ success: true, message: "Swarm attempt state reset" }, null, 2);
  },
});

export const reviewTools = {
  swarm_review,
  swarm_review_feedback,
  swarm_revoke_attempts,
  swarm_reset,
};
