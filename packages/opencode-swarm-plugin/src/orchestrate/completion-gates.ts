/**
 * swarm_complete — verification, contract and evaluation gates
 *
 * Runs the three pre-completion gates in their original order:
 *
 * 1. verification gate (typecheck/tests) — blocks completion on failure
 * 2. contract validation — records scope violations, never blocks
 * 3. self-evaluation parsing — blocks completion on invalid/failed evaluation
 *
 * The caller renders the returned payload byte-for-byte as before; the gate
 * order and every payload field are preserved from the inline implementation.
 */
import { z } from "zod";
import { matchesGlob } from "node:path";
import { type Evaluation, EvaluationSchema } from "../schemas";
import {
  runVerificationGate,
  type VerificationGateResult,
} from "../swarm-verify";

/** Result of comparing touched files against the worker handoff contract. */
export interface ContractValidation {
  valid: boolean;
  violations: string[];
}

/** Gates passed: the caller may proceed to close the cell. */
export interface CompletionGatesPassed {
  kind: "ok";
  verificationResult: VerificationGateResult | null;
  contractValidation: ContractValidation | null;
  contractWarning?: string;
  parsedEvaluation?: Evaluation;
}

/** A gate rejected completion; `payload` is the exact response object. */
export interface CompletionGatesRejected {
  kind: "rejected";
  payload: Record<string, unknown>;
}

/** Outcome of running the pre-completion gates. */
export type CompletionGatesOutcome =
  | CompletionGatesPassed
  | CompletionGatesRejected;

/** Expands `{a,b}` alternatives; `node:path.matchesGlob` does not support braces. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open);
  if (close === -1) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const alternatives = pattern.slice(open + 1, close).split(",");
  return alternatives.flatMap((alternative) => expandBraces(`${prefix}${alternative}${suffix}`));
}

function matchesPattern(path: string, pattern: string): boolean {
  return expandBraces(pattern).some((expanded) => matchesGlob(path, expanded));
}

/**
 * Validate that files_touched is a subset of files_owned (supports globs)
 *
 * Checks contract compliance - workers should only modify files they own.
 * Glob patterns in files_owned are matched against files_touched paths.
 *
 * @param files_touched - Actual files modified by the worker
 * @param files_owned - Files the worker is allowed to modify (may include globs)
 * @returns Validation result with violations list
 *
 * @example
 * ```typescript
 * // Exact match - passes
 * validateContract(["src/a.ts"], ["src/a.ts", "src/b.ts"])
 * // => { valid: true, violations: [] }
 *
 * // Glob match - passes
 * validateContract(["src/auth/service.ts"], ["src/auth/**"])
 * // => { valid: true, violations: [] }
 *
 * // Violation - fails
 * validateContract(["src/other.ts"], ["src/auth/**"])
 * // => { valid: false, violations: ["src/other.ts"] }
 * ```
 */
export function validateContract(
  files_touched: string[],
  files_owned: string[],
): ContractValidation {
  // Empty files_touched is valid (read-only work)
  if (files_touched.length === 0) {
    return { valid: true, violations: [] };
  }

  const violations: string[] = [];

  for (const touchedFile of files_touched) {
    let matched = false;

    for (const ownedPattern of files_owned) {
      // Check if pattern is a glob or exact match
      if (
        ownedPattern.includes("*") ||
        ownedPattern.includes("?") ||
        ownedPattern.includes("{")
      ) {
        // Glob pattern - node:path.matchesGlob (with brace expansion)
        if (matchesPattern(touchedFile, ownedPattern)) {
          matched = true;
          break;
        }
      } else {
        // Exact match
        if (touchedFile === ownedPattern) {
          matched = true;
          break;
        }
      }
    }

    if (!matched) {
      violations.push(touchedFile);
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Get files_owned for a subtask from DecompositionGeneratedEvent
 *
 * Queries the event log for the decomposition that created this epic,
 * then extracts the files array for the matching subtask.
 *
 * @param projectKey - Project path
 * @param epicId - Epic ID
 * @param subtaskId - Subtask cell ID
 * @returns Array of file patterns this subtask owns, or null if not found
 */
async function getSubtaskFilesOwned(
  projectKey: string,
  epicId: string,
  subtaskId: string,
): Promise<string[] | null> {
  try {
    // Import readEvents from swarm-mail
    const { readEvents } = await import("swarm-mail");

    // Query for decomposition_generated events for this epic
    const events = await readEvents(
      {
        projectKey,
        types: ["decomposition_generated"],
      },
      projectKey,
    );

    // Find the event for this epic
    const decompositionEvent = events.find(
      (e: any) => e.type === "decomposition_generated" && e.epic_id === epicId,
    );

    if (!decompositionEvent) {
      console.warn(
        `[swarm_complete] No decomposition event found for epic ${epicId}`,
      );
      return null;
    }

    // Extract subtask index from subtask ID (e.g., "bd-abc123.0" -> 0)
    // Subtask IDs follow pattern: epicId.index
    const subtaskMatch = subtaskId.match(/\.(\d+)$/);
    if (!subtaskMatch) {
      console.warn(
        `[swarm_complete] Could not parse subtask index from ${subtaskId}`,
      );
      return null;
    }

    const subtaskIndex = parseInt(subtaskMatch[1], 10);
    const subtasks = (decompositionEvent as any).subtasks || [];

    if (subtaskIndex >= subtasks.length) {
      console.warn(
        `[swarm_complete] Subtask index ${subtaskIndex} out of range (${subtasks.length} subtasks)`,
      );
      return null;
    }

    const subtask = subtasks[subtaskIndex];
    return subtask.files || [];
  } catch (error) {
    console.error(`[swarm_complete] Failed to query subtask files:`, error);
    return null;
  }
}

/**
 * Run verification, contract and evaluation gates for a completion.
 *
 * @param params.projectKey - project path used for verification and events
 * @param params.beadId - bead being completed (subtask IDs use `epic.index`)
 * @param params.filesTouched - files the worker modified, when reported
 * @param params.skipVerification - bypass the verification gate
 * @param params.evaluation - raw self-evaluation JSON, when provided
 * @returns either a rejection payload or the gate results
 */
export async function evaluateCompletionGates(params: {
  projectKey: string;
  beadId: string;
  filesTouched: string[] | undefined;
  skipVerification: boolean | undefined;
  evaluation: string | undefined;
}): Promise<CompletionGatesOutcome> {
  const { projectKey, beadId, filesTouched, skipVerification, evaluation } =
    params;

  // Run Verification Gate unless explicitly skipped
  let verificationResult: VerificationGateResult | null = null;

  if (!skipVerification && filesTouched?.length) {
    verificationResult = await runVerificationGate(
      filesTouched,
      false,
      projectKey,
    );

    // Block completion if verification failed
    if (!verificationResult.passed) {
      return {
        kind: "rejected",
        payload: {
          success: false,
          error: "Verification Gate FAILED - fix issues before completing",
          verification: {
            passed: false,
            summary: verificationResult.summary,
            blockers: verificationResult.blockers,
            steps: verificationResult.steps.map((s) => ({
              name: s.name,
              passed: s.passed,
              skipped: s.skipped,
              skipReason: s.skipReason,
              error: s.error?.slice(0, 200),
            })),
          },
          hint:
            verificationResult.blockers.length > 0
              ? `Fix these issues: ${verificationResult.blockers.map((b, i) => `${i + 1}. ${b}`).join(", ")}. Use skip_verification=true only as last resort.`
              : "Fix the failing checks and try again. Use skip_verification=true only as last resort.",
          gate_function:
            "IDENTIFY → RUN → READ → VERIFY → CLAIM (you are at VERIFY, claim blocked)",
        },
      };
    }
  }

  // Contract Validation - check files_touched against WorkerHandoff contract
  let contractValidation: ContractValidation | null = null;
  let contractWarning: string | undefined;

  if (filesTouched && filesTouched.length > 0) {
    // Extract epic ID from subtask ID
    const isSubtask = beadId.includes(".");

    if (isSubtask) {
      const epicId = beadId.split(".")[0];

      // Query decomposition event for files_owned
      const filesOwned = await getSubtaskFilesOwned(
        projectKey,
        epicId,
        beadId,
      );

      if (filesOwned) {
        contractValidation = validateContract(filesTouched, filesOwned);

        if (!contractValidation.valid) {
          // Contract violation - log warning (don't block completion)
          contractWarning = `⚠️  CONTRACT VIOLATION: Modified files outside owned scope
              
**Files owned**: ${filesOwned.join(", ")}
**Files touched**: ${filesTouched.join(", ")}
**Violations**: ${contractValidation.violations.join(", ")}

This indicates scope creep - the worker modified files they weren't assigned.
This will be recorded as a negative learning signal.`;

          console.warn(`[swarm_complete] ${contractWarning}`);
        } else {
          console.log(
            `[swarm_complete] Contract validation passed: all ${filesTouched.length} files within owned scope`,
          );
        }
      } else {
        console.warn(
          `[swarm_complete] Could not retrieve files_owned for contract validation - skipping`,
        );
      }
    }
  }

  // Parse and validate evaluation if provided
  let parsedEvaluation: Evaluation | undefined;
  if (evaluation) {
    try {
      parsedEvaluation = EvaluationSchema.parse(JSON.parse(evaluation));
    } catch (error) {
      return {
        kind: "rejected",
        payload: {
          success: false,
          error: "Invalid evaluation format",
          details: error instanceof z.ZodError ? error.issues : String(error),
        },
      };
    }

    // If evaluation failed, don't complete
    if (!parsedEvaluation.passed) {
      return {
        kind: "rejected",
        payload: {
          success: false,
          error: "Self-evaluation failed",
          retry_suggestion: parsedEvaluation.retry_suggestion,
          feedback: parsedEvaluation.overall_feedback,
        },
      };
    }
  }

  return {
    kind: "ok",
    verificationResult,
    contractValidation,
    contractWarning,
    parsedEvaluation,
  };
}
