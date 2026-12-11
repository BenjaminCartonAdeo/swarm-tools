/**
 * Plugin after-hook — completion / verification side effect
 *
 * Mirrors the coordinator lifecycle into the coordinator context so the
 * planning guardrails stay accurate:
 * - `hive_create_epic` → record the epic id for the session
 * - `hive_close` → drop the coordinator context once the active epic closes
 *
 * It also verifies blocker transitions on `hive_update` and captures them for
 * analytics. Extracted verbatim from the `tool.execute.after` hook in
 * `src/index.ts`; eval capture stays dynamically imported and non-fatal so the
 * hook can never block tool execution.
 */
import {
  clearCoordinatorContext,
  getCoordinatorContext,
  isInCoordinatorContext,
  setCoordinatorContext,
} from "../../planning-guardrails.js";

/** Input handed to the after-hook by OpenCode. */
export interface ToolExecuteInput {
  tool: string;
  sessionID: string;
}

/** Mutable view of the tool output the after-hook may read. */
export interface ToolOutput {
  output?: string;
}

/**
 * Capture the epic id when an epic is created, and clear the coordinator
 * context when the active epic is closed.
 */
export function trackEpicLifecycle(
  input: ToolExecuteInput,
  output: ToolOutput,
): void {
  const toolName = input.tool;

  // Capture epic ID when epic is created (for coordinator context)
  if (toolName === "hive_create_epic" && output.output) {
    try {
      const result = JSON.parse(output.output);
      if (result.epic?.id) {
        setCoordinatorContext({
          isCoordinator: true,
          epicId: result.epic.id,
          sessionId: input.sessionID,
        });
      }
    } catch {
      // Parsing failed - ignore
    }
  }

  // Clear coordinator context when epic is closed
  const sessionId = input.sessionID || "unknown";
  if (
    toolName === "hive_close" &&
    output.output &&
    isInCoordinatorContext(sessionId)
  ) {
    const ctx = getCoordinatorContext(sessionId);
    try {
      // Check if the closed cell is the active epic
      const result = JSON.parse(output.output);
      if (result.id === ctx.epicId) {
        clearCoordinatorContext(sessionId);
      }
    } catch {
      // Parsing failed - ignore
    }
  }
}

/**
 * Capture blocker resolution/detection when `hive_update` flips a status.
 * Non-fatal: eval capture never blocks tool execution.
 */
export async function captureBlockerTransitions(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  if (input.tool !== "hive_update") {
    return;
  }

  try {
    const result = output.output ? JSON.parse(output.output) : {};
    const newStatus = result.status;
    const previousStatus = result.previous_status;
    const epicId = getCoordinatorContext().epicId || "unknown";

    // captureBlockerResolved - status changed FROM blocked
    if (previousStatus === "blocked" && newStatus !== "blocked") {
      const { captureBlockerResolved } = await import("../../eval-capture.js");
      await captureBlockerResolved({
        session_id: input.sessionID,
        epic_id: epicId,
        worker_id: result.worker_id || "unknown",
        subtask_id: result.id || "unknown",
        blocker_type: result.blocker_type || "unknown",
        resolution: result.resolution || "Status changed to " + newStatus,
      });
    }

    // captureBlockerDetected - status changed TO blocked
    if (newStatus === "blocked" && previousStatus !== "blocked") {
      const { captureBlockerDetected } = await import("../../eval-capture.js");
      await captureBlockerDetected({
        session_id: input.sessionID,
        epic_id: epicId,
        worker_id: result.worker_id || "unknown",
        subtask_id: result.id || "unknown",
        blocker_type: result.blocker_type || "unknown",
        blocker_description:
          result.blocker_description ||
          result.description ||
          "No description provided",
      });
    }
  } catch {
    // Non-fatal - eval capture should never block tool execution
  }
}
