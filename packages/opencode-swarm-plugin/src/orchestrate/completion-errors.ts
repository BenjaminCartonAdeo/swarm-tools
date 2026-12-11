/**
 * swarm_complete — failure handling
 *
 * Builds the catch-block side effects for `swarm_complete`: classify the failed
 * step, notify the coordinator over swarm mail, capture a `subtask_failed`
 * coordinator event, and return the structured error payload. Every step is
 * best-effort: a failing notification or capture never changes the payload.
 */
import { sendSwarmMessage } from "swarm-mail";
import { captureCoordinatorEvent } from "../eval-capture";
import { classifyCompletionFailure } from "./completion-failure";

/** Inputs collected by the caller when completion throws. */
export interface CompletionFailureParams {
  error: unknown;
  projectKey: string;
  beadId: string;
  agentName: string;
  summary: string;
  filesTouched?: string[];
  skipVerification?: boolean;
  epicId: string;
  startTime?: number;
  sessionId?: string;
}

/**
 * Handle a thrown completion error and build the structured response.
 *
 * @param params - error plus the completion context needed for notification
 * @returns the error payload rendered by `JSON.stringify(..., null, 2)`
 */
export async function handleCompletionFailure(
  params: CompletionFailureParams,
): Promise<Record<string, unknown>> {
  const {
    error,
    projectKey,
    beadId,
    agentName,
    summary,
    filesTouched,
    skipVerification,
    epicId,
    startTime,
    sessionId,
  } = params;

  const errorMessage = error instanceof Error ? error.message : String(error);
  const errorStack = error instanceof Error ? error.stack : undefined;

  // Determine which step failed
  const failedStep = classifyCompletionFailure(errorMessage);

  // Build error notification body
  const errorBody = [
    `## ⚠️ SWARM_COMPLETE FAILED`,
    "",
    `**Bead**: ${beadId}`,
    `**Agent**: ${agentName}`,
    `**Failed Step**: ${failedStep}`,
    "",
    `### Error Message`,
    "```",
    errorMessage,
    "```",
    "",
    errorStack
      ? `### Stack Trace\n\`\`\`\n${errorStack.slice(0, 1000)}\n\`\`\`\n`
      : "",
    `### Context`,
    `- **Summary**: ${summary}`,
    `- **Files touched**: ${filesTouched?.length ? filesTouched.join(", ") : "none"}`,
    `- **Skip verification**: ${skipVerification ?? false}`,
    "",
    `### Recovery Actions`,
    "1. Check error message for specific issue",
    "2. Review failed step (typecheck, tests, cell close, etc.)",
    "3. Fix underlying issue or use skip flags if appropriate",
    "4. Retry swarm_complete after fixing",
  ]
    .filter(Boolean)
    .join("\n");

  // Send urgent notification to coordinator
  let notificationSent = false;
  try {
    await sendSwarmMessage({
      projectPath: projectKey,
      fromAgent: agentName,
      toAgents: [], // Thread broadcast to coordinator
      subject: `FAILED: swarm_complete for ${beadId}`,
      body: errorBody,
      threadId: epicId,
      importance: "urgent",
    });
    notificationSent = true;
  } catch (mailError) {
    // Even swarm mail failed - log to console as last resort
    console.error(
      `[swarm_complete] CRITICAL: Failed to notify coordinator of failure for ${beadId}:`,
      mailError,
    );
    console.error(`[swarm_complete] Original error:`, error);
  }

  // Capture subtask failure outcome
  try {
    const durationMs = startTime ? Date.now() - startTime : 0;
    captureCoordinatorEvent({
      session_id: sessionId || "unknown",
      epic_id: epicId,
      timestamp: new Date().toISOString(),
      event_type: "OUTCOME",
      outcome_type: "subtask_failed",
      payload: {
        bead_id: beadId,
        duration_ms: durationMs,
        failed_step: failedStep,
        error_message: errorMessage.slice(0, 500),
      },
    });
  } catch (captureError) {
    // Non-fatal - don't block error return if capture fails
    console.warn(
      "[swarm_complete] Failed to capture subtask_failed:",
      captureError,
    );
  }

  // Return structured error instead of throwing
  // This ensures the agent sees the actual error message
  return {
    success: false,
    error: `swarm_complete failed: ${errorMessage}`,
    failed_step: failedStep,
    bead_id: beadId,
    agent_name: agentName,
    coordinator_notified: notificationSent,
    stack_trace: errorStack?.slice(0, 500),
    hint: "Check the error message above. Common issues: bead not found, session not initialized.",
    context: {
      summary,
      files_touched: filesTouched || [],
      skip_verification: skipVerification ?? false,
    },
    recovery: {
      steps: [
        "1. Check the error message above for specific issue",
        `2. Review failed step: ${failedStep}`,
        "3. Fix underlying issue or use skip flags if appropriate",
        "4. Retry swarm_complete after fixing",
      ],
      common_fixes: {
        "Verification Gate":
          "Use skip_verification=true to bypass (not recommended)",
        "Cell close":
          "Check cell status with hive_query(), may need hive_update() first",
        "Self-evaluation":
          "Check evaluation JSON format matches EvaluationSchema",
      },
    },
  };
}
