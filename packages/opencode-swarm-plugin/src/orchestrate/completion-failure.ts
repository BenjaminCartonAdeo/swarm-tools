/**
 * swarm_complete — failure classification
 *
 * Maps a thrown error message to the completion step that most likely failed.
 * Extracted from `swarm_complete`'s catch block; the order of the checks is
 * significant and mirrors the original if/else chain (first match wins).
 */

/** Human-readable completion step inferred from an error message. */
export type CompletionFailedStep =
  | "Verification Gate (typecheck/tests)"
  | "Self-evaluation parsing"
  | "Bead close"
  | "Memory storage (non-fatal)"
  | "File reservation release"
  | "Swarm mail notification"
  | "unknown";

/**
 * Classify which phase of a completion attempt failed.
 *
 * @param errorMessage - the thrown error's message
 */
export function classifyCompletionFailure(
  errorMessage: string,
): CompletionFailedStep {
  if (errorMessage.includes("verification")) {
    return "Verification Gate (typecheck/tests)";
  }
  if (errorMessage.includes("evaluation")) {
    return "Self-evaluation parsing";
  }
  if (errorMessage.includes("bead") || errorMessage.includes("close")) {
    return "Bead close";
  }
  if (errorMessage.includes("memory") || errorMessage.includes("semantic")) {
    return "Memory storage (non-fatal)";
  }
  if (
    errorMessage.includes("reservation") ||
    errorMessage.includes("release")
  ) {
    return "File reservation release";
  }
  if (errorMessage.includes("message") || errorMessage.includes("mail")) {
    return "Swarm mail notification";
  }
  return "unknown";
}
