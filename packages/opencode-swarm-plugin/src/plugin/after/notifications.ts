/**
 * Plugin after-hook — notification / skill side effect
 *
 * Feeds eval capture from tool output when a notification or skill load
 * happens during a session:
 * - `task` → researcher spawn
 * - `skills_use` → skill loaded
 * - `swarmmail_inbox` → inbox checked
 * - `swarmmail_send` → scope-change decision
 *
 * Extracted verbatim from the `tool.execute.after` hook in `src/index.ts`.
 * Every capture is dynamically imported and non-fatal: eval capture must never
 * block tool execution, and a JSON parse failure on non-JSON output is
 * swallowed on purpose.
 */
import { getCoordinatorContext } from "../../planning-guardrails.js";
import type { ToolExecuteInput, ToolOutput } from "./completion.js";

/** Session + epic identity every capture event carries. */
function captureIdentity(input: ToolExecuteInput): {
  session_id: string;
  epic_id: string;
} {
  const ctx = getCoordinatorContext();
  return {
    session_id: input.sessionID,
    epic_id: ctx.epicId || "unknown",
  };
}

/**
 * `task` tool → captureResearcherSpawned.
 *
 * In the after hook only the output is available, so a researcher task is
 * detected from the shape of the result.
 */
async function captureResearcherTask(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  if (input.tool !== "task") {
    return;
  }

  try {
    const result = output.output ? JSON.parse(output.output) : {};
    // Check if this was a researcher task by looking at the result
    if (result.researcher_id || result.research_topic || result.tools_used) {
      const { captureResearcherSpawned } = await import("../../eval-capture.js");
      await captureResearcherSpawned({
        ...captureIdentity(input),
        researcher_id: result.researcher_id || "unknown",
        research_topic: result.research_topic || "unknown",
        tools_used: result.tools_used || [],
      });
    }
  } catch {
    // Non-fatal - eval capture should never block tool execution
    // Also catches JSON parse errors for non-JSON output
  }
}

/**
 * `skills_use` tool → captureSkillLoaded.
 */
async function captureSkillUse(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  if (input.tool !== "skills_use") {
    return;
  }

  try {
    const { captureSkillLoaded } = await import("../../eval-capture.js");
    const result = output.output ? JSON.parse(output.output) : {};
    const skillName = result.skill_name || result.name || "unknown";
    const context = result.context;
    await captureSkillLoaded({
      ...captureIdentity(input),
      skill_name: skillName,
      context: context,
    });
  } catch {
    // Non-fatal - eval capture should never block tool execution
  }
}

/**
 * `swarmmail_inbox` tool → captureInboxChecked.
 */
async function captureInboxCheck(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  if (input.tool !== "swarmmail_inbox") {
    return;
  }

  try {
    const { captureInboxChecked } = await import("../../eval-capture.js");
    const result = output.output ? JSON.parse(output.output) : {};
    await captureInboxChecked({
      ...captureIdentity(input),
      message_count: result.message_count || 0,
      urgent_count: result.urgent_count || 0,
    });
  } catch (err) {
    console.warn("[eval-capture] captureInboxChecked failed:", err);
  }
}

/**
 * `swarmmail_send` tool → captureScopeChangeDecision when the message carries
 * a scope change.
 */
async function captureScopeChange(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  if (input.tool !== "swarmmail_send") {
    return;
  }

  try {
    const result = output.output ? JSON.parse(output.output) : {};
    // Check if this was a scope change message by looking at the result
    if (result.scope_change || result.original_scope || result.new_scope) {
      const { captureScopeChangeDecision } = await import(
        "../../eval-capture.js"
      );
      const { session_id, epic_id } = captureIdentity(input);
      const threadId = result.thread_id || epic_id;

      await captureScopeChangeDecision({
        session_id,
        epic_id: threadId,
        worker_id: result.worker_id || "unknown",
        subtask_id: result.subtask_id || "unknown",
        approved: result.approved ?? false,
        original_scope: result.original_scope,
        new_scope: result.new_scope,
        requested_scope: result.requested_scope,
        rejection_reason: result.rejection_reason,
        estimated_time_add: result.estimated_time_add,
      });
    }
  } catch {
    // Non-fatal - eval capture should never block tool execution
  }
}

/**
 * Emit eval-capture events for notification and skill tools, in the same order
 * the original hook used.
 */
export async function captureNotificationEvents(
  input: ToolExecuteInput,
  output: ToolOutput,
): Promise<void> {
  await captureResearcherTask(input, output);
  await captureSkillUse(input, output);
  await captureInboxCheck(input, output);
  await captureScopeChange(input, output);
}
