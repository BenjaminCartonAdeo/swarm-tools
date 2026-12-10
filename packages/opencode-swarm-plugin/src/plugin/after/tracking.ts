/**
 * Plugin after-hook — tracking side effect
 *
 * Shrinks oversized tool output before it reaches the context window, then
 * mirrors the Agent Mail session (registration, reservations) from observed
 * tool output so reservations can be released when a worker completes.
 *
 * Extracted verbatim from the `tool.execute.after` hook in `src/index.ts`.
 * The hook body, its ordering and the Agent Mail session state all stay
 * owned by the plugin closure — this module only receives the tracking
 * callbacks through `AgentMailTracking`.
 */
import type { AgentMailState } from "../../agent-mail.js";
import { guardrailOutput } from "../../output-guardrails.js";

/** Mutable view of the tool output the after-hook may rewrite. */
export interface ToolOutput {
  output?: string;
}

/**
 * Smallest surface the plugin closure has to hand to the tracking side effect.
 *
 * `getState` must return the live object (not a copy) so reservation ids are
 * appended to the session state the closure holds.
 */
export interface AgentMailTracking {
  getState: () => AgentMailState | null;
  setState: (state: AgentMailState | null) => void;
  releaseReservations: () => Promise<void>;
}

/**
 * Apply output guardrails to prevent context blowout from MCP tools.
 * Skips empty output and tools that are on the guardrail skip list.
 */
export function applyOutputGuardrails(
  toolName: string,
  output: ToolOutput,
): void {
  if (output.output && typeof output.output === "string") {
    const guardrailResult = guardrailOutput(toolName, output.output);
    if (guardrailResult.truncated) {
      output.output = guardrailResult.output;
    }
  }
}

/**
 * Track Agent Mail state for later cleanup: registration and reservations.
 * Parsing failures are ignored — the hook must never block tool execution.
 */
export function trackAgentMailState(
  toolName: string,
  output: ToolOutput,
  tracking: AgentMailTracking,
): void {
  if (toolName === "agentmail_init" && output.output) {
    try {
      const result = JSON.parse(output.output);
      if (result.agent) {
        tracking.setState({
          projectKey: result.project?.human_key || "",
          agentName: result.agent.name,
          reservations: [],
          startedAt: new Date().toISOString(),
        });
      }
    } catch {
      // Parsing failed - ignore
    }
  }

  if (toolName === "agentmail_reserve" && output.output) {
    const state = tracking.getState();
    if (state) {
      // Extract reservation count from output if present
      const match = output.output.match(/Reserved (\d+) path/);
      if (match) {
        // Track reservation for cleanup
        state.reservations.push(Date.now());
      }
    }
  }
}

/**
 * Auto-release reservations after `swarm_complete` when a session is tracked.
 */
export async function releaseOnSwarmComplete(
  toolName: string,
  tracking: AgentMailTracking,
): Promise<void> {
  if (toolName === "swarm_complete" && tracking.getState()) {
    await tracking.releaseReservations();
  }
}
