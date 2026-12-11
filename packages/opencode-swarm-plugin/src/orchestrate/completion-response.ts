/**
 * swarm_complete — success response assembly
 *
 * Builds the exact success payload returned by `swarm_complete` once the cell
 * is closed. Pure object construction: no I/O, no side effects. The key order
 * and nested ternaries are preserved from the inline implementation so the
 * serialized payload stays byte-identical.
 */
import type { Evaluation } from "../schemas";
import type { VerificationGateResult } from "../swarm-verify";
import type { ContractValidation } from "./completion-gates";
import type { PatternObservations } from "./completion-patterns";

/** Memory information produced by `formatMemoryStoreOnSuccess`. */
export interface CompletionMemoryInfo {
  information: string;
  metadata: string;
  instruction: string;
}

/** Everything the success payload is derived from. */
export interface BuildCompletionResponseParams {
  beadId: string;
  resultText: string;
  commitSha?: string;
  commitMessage?: string;
  commitBranch?: string;
  reservationsReleased: boolean;
  reservationsReleasedCount: number;
  reservationsReleaseError?: string;
  synced: boolean;
  syncError?: string;
  messageSent: boolean;
  messageError?: string;
  deferredResolved: boolean;
  deferredError?: string;
  agentRegistered: boolean;
  registrationWarning?: string;
  verificationResult: VerificationGateResult | null;
  skipVerification?: boolean;
  filesTouched?: string[];
  memoryStored: boolean;
  memoryError?: string;
  memoryInfo: CompletionMemoryInfo;
  outcomeScored: boolean;
  outcomeFeedbackType?: string;
  outcomeScore?: number;
  outcomeReasoning?: string;
  contractValidation: ContractValidation | null;
  contractWarning?: string;
  patternObservations: PatternObservations;
}

/**
 * Assemble the success response for a completed subtask.
 *
 * @param params - completion results collected by the caller
 * @returns the response object rendered by `JSON.stringify(..., null, 2)`
 */
export function buildCompletionResponse(
  params: BuildCompletionResponseParams,
): Record<string, unknown> {
  const {
    beadId,
    resultText,
    commitSha,
    commitMessage,
    commitBranch,
    reservationsReleased,
    reservationsReleasedCount,
    reservationsReleaseError,
    synced,
    syncError,
    messageSent,
    messageError,
    deferredResolved,
    deferredError,
    agentRegistered,
    registrationWarning,
    verificationResult,
    skipVerification,
    filesTouched,
    memoryStored,
    memoryError,
    memoryInfo,
    outcomeScored,
    outcomeFeedbackType,
    outcomeScore,
    outcomeReasoning,
    contractValidation,
    contractWarning,
    patternObservations,
  } = params;

  return {
    success: true,
    bead_id: beadId,
    closed: true,
    result: resultText,
    commit: commitSha
      ? { sha: commitSha, message: commitMessage, branch: commitBranch }
      : undefined,
    reservations_released: reservationsReleased,
    reservations_released_count: reservationsReleasedCount,
    reservations_release_error: reservationsReleaseError,
    synced,
    sync_error: syncError,
    message_sent: messageSent,
    message_error: messageError,
    deferred_resolved: deferredResolved,
    deferred_error: deferredError,
    agent_registration: {
      verified: agentRegistered,
      warning: registrationWarning || undefined,
    },
    verification_gate: verificationResult
      ? {
          passed: true,
          summary: verificationResult.summary,
          steps: verificationResult.steps.map((s) => ({
            name: s.name,
            passed: s.passed,
            skipped: s.skipped,
            skipReason: s.skipReason,
          })),
        }
      : skipVerification
        ? { skipped: true, reason: "skip_verification=true" }
        : { skipped: true, reason: "no files_touched provided" },
    learning_prompt: `## Reflection

Did you learn anything reusable during this subtask? Consider:

1. **Patterns**: Any code patterns or approaches that worked well?
2. **Gotchas**: Edge cases or pitfalls to warn future agents about?
3. **Best Practices**: Domain-specific guidelines worth documenting?
4. **Tool Usage**: Effective ways to use tools for this type of task?

If you discovered something valuable, use \`swarm_learn\` or \`skills_create\` to preserve it as a skill for future swarms.

Files touched: ${filesTouched?.join(", ") || "none recorded"}`,
    // Automatic memory capture (MANDATORY)
    memory_capture: {
      attempted: true,
      stored: memoryStored,
      error: memoryError,
      information: memoryInfo.information,
      metadata: memoryInfo.metadata,
      note: memoryStored
        ? "Learning automatically stored in hivemind"
        : `Failed to store: ${memoryError}. Learning lost unless hivemind is available.`,
    },
    // Outcome scoring (learning system integration)
    outcome_scoring: outcomeScored
      ? {
          scored: true,
          feedback_type: outcomeFeedbackType,
          score: outcomeScore,
          reasoning: outcomeReasoning,
          note: "Outcome scored and stored for pattern maturity tracking",
        }
      : {
          scored: false,
          note: "Outcome scoring failed (non-fatal)",
        },
    // Contract validation result
    contract_validation: contractValidation
      ? {
          validated: true,
          passed: contractValidation.valid,
          violations: contractValidation.violations,
          warning: contractWarning,
          note: contractValidation.valid
            ? "All files within owned scope"
            : "Scope violation detected - recorded as negative learning signal",
        }
      : {
          validated: false,
          reason: "No files_owned contract found (non-epic subtask or decomposition event missing)",
        },
    // Pattern observations for anti-pattern auto-deprecation
    pattern_observations: patternObservations,
  };
}
