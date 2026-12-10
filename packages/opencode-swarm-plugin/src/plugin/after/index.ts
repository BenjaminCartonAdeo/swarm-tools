/**
 * Plugin after-hook composition
 *
 * The `tool.execute.after` hook is a chain of independent side effects. Each
 * lives in its own module and this file keeps the original execution order:
 *
 * 1. guardrail the output (tracking)
 * 2. mirror Agent Mail registration/reservations (tracking)
 * 3. release reservations after `swarm_complete` (tracking)
 * 4. mirror the coordinator epic lifecycle + capture blocker transitions
 *    (completion/verification)
 * 5. capture notification/skill events (notification)
 *
 * The hook registration itself stays in `src/index.ts`.
 */
import {
  captureBlockerTransitions,
  trackEpicLifecycle,
  type ToolExecuteInput,
  type ToolOutput,
} from "./completion.js";
import { captureNotificationEvents } from "./notifications.js";
import {
  applyOutputGuardrails,
  releaseOnSwarmComplete,
  trackAgentMailState,
  type AgentMailTracking,
} from "./tracking.js";

export type { AgentMailTracking, ToolExecuteInput, ToolOutput };

/**
 * Run every `tool.execute.after` side effect for one tool call.
 *
 * Order matters: output is guardrailed before anything parses it, and the
 * Agent Mail state is tracked before a completion can release reservations.
 */
export async function runToolExecuteAfter(
  input: ToolExecuteInput,
  output: ToolOutput,
  tracking: AgentMailTracking,
): Promise<void> {
  const toolName = input.tool;

  // Apply output guardrails to prevent context blowout
  applyOutputGuardrails(toolName, output);

  // Track Agent Mail state for cleanup
  trackAgentMailState(toolName, output, tracking);

  // Auto-release after swarm:complete
  await releaseOnSwarmComplete(toolName, tracking);

  // Capture epic ID when epic is created; clear it when the epic closes
  trackEpicLifecycle(input, output);

  // Note: hive_sync should be called explicitly at session end
  // Auto-sync was removed because bd CLI is deprecated
  // The hive_sync tool handles flushing to JSONL and git commit/push

  // ===== EVAL CAPTURE WIRING =====
  // Wire orphaned capture functions to tool execution
  // Pattern: dynamic import + try-catch + non-fatal (never blocks tool execution)
  await captureBlockerTransitions(input, output);
  await captureNotificationEvents(input, output);
}
