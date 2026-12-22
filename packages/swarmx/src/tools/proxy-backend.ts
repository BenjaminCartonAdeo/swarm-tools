/**
 * Special-tool dispatch and the backend runner for `executeSpec`.
 *
 * Split out of `proxy.ts` so the executor keeps only the deprecated throw, the
 * call-context/permission checks, the guard pass and the three routing steps.
 * `swarm_complete`, `swarm_review`, `swarm_review_feedback` keep their early
 * returns here, after every guard has already run.
 */
import {
  LocalToolError,
  UnsupportedToolError,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
  type ToolSpec,
} from "../types";
import { recordCompletionSource } from "../workunit/store";
import { nativeConflict } from "./errors";
import { runWorktreeCleanup } from "./inspect";
import { executeReviewFeedback, parseWorkerVerification, runReviewBackend } from "./review";
import {
  canonicalProjectRoot,
  nativeWorkerUnit,
  requireAssignedWorkerScope,
  runToolForSession,
} from "./runtime";
import type { AssignedWorkerScope } from "./runtime";
import {
  DECOMPOSITION_HISTORY_TOOL_NAMES,
  runDecomposition,
  runSpawnRetry,
} from "./proxy-rules";

// ---------------------------------------------------------------------------
// Native WorkUnit completion routing (Task 13d2).
// Writes go through actor-checked MissionCommands only.
// ---------------------------------------------------------------------------

async function submitNativeCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  worker: AssignedWorkerScope,
): Promise<ToolExecuteResult> {
  if (context.sessionID === undefined) {
    throw new LocalToolError("swarm_complete", "runtime_unavailable", "worker session is not available");
  }
  const { unit, workUnit } = await nativeWorkerUnit(runtime, worker, "swarm_complete");
  // A missing start_time falls back to the assignment clock: the submission
  // time would turn the whole task life into the reported duration.
  const startTime = typeof args.start_time === "number" ? args.start_time : unit.created_at;
  const verification = parseWorkerVerification(args.verification);
  const filesTouched = Array.isArray(args.files_touched) ? (args.files_touched as string[]) : [];
  const evidence = {
    filesTouched,
    summary: args.summary as string,
    startTime,
    projectPath: typeof args.project_key === "string" ? args.project_key : await canonicalProjectRoot("swarm_complete", runtime),
    epicID: worker.marker.epicID,
    workerAgentName: worker.agent.name,
    // recordedAt is pinned so an identical replay hashes to the same evidence.
    ...(verification === undefined ? {} : { verification: { ...verification, recordedAt: startTime } }),
  };
  try {
    await workUnit.commands.submit({ kind: "worker", sessionId: context.sessionID }, { unitId: unit.id, evidence });
  } catch (error) {
    throw nativeConflict("swarm_complete", error);
  }
  // Persist where the completion came from (first writer wins): a worker's own
  // submission is distinguishable from a broker-captured result at review time.
  await recordCompletionSource(workUnit.db, unit.id, "worker");
  return {
    output: {
      success: true,
      status: "pending_review",
      bead_id: worker.marker.cellID,
      files_touched: filesTouched,
      message: "Completion submitted; the coordinator must review the scoped diff before finalization.",
    },
    content: `Completion for ${worker.marker.cellID} submitted; awaiting coordinator review.`,
  };
}

/**
 * Dispatches the tools that never reach the generic backend runner.
 *
 * `swarm_complete` is the only one whose guards ran in the previous phase; the
 * submission re-reads the worker scope to keep the actor-checked command the
 * single write. Every early return here is the pre-split early return.
 */
export async function dispatchSpecialTool(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  sessionID: string,
): Promise<ToolExecuteResult | null> {
  if (spec.name === "swarm_complete") {
    const scope = await requireAssignedWorkerScope(runtime, context, "swarm_complete");
    return submitNativeCompletion(runtime, context, args, scope);
  }
  if (spec.name === "swarm_review") {
    return runReviewBackend(spec, runtime, context, args, sessionID);
  }
  if (spec.name === "swarm_review_feedback") {
    return executeReviewFeedback(runtime, context, args);
  }
  if (spec.name === "swarm_worktree_cleanup") {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runWorktreeCleanup(runtime, args, sessionID, backendName);
  }
  if (spec.name === "swarm_spawn_retry") {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runSpawnRetry(runtime, context, args, backendName, sessionID);
  }
  if (DECOMPOSITION_HISTORY_TOOL_NAMES.has(spec.name)) {
    const backendName = spec.backendName;
    if (backendName === undefined) {
      throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
    }
    return runDecomposition(runtime, spec.name, args, backendName, sessionID);
  }
  return null;
}

/** Runs a `kind === "backend"` spec through the CLI runner. */
export async function runBackendSpec(
  spec: ToolSpec,
  runtime: SwarmxRuntime,
  args: Record<string, unknown>,
  sessionID: string,
): Promise<ToolExecuteResult> {
  const backendName = spec.backendName;
  if (backendName === undefined) {
    throw new UnsupportedToolError(spec.name, "backendName manquant dans le catalogue");
  }
  const slowBackend = spec.name === "swarm_complete";
  // No-op: no git staging was performed, so nothing to reset.
  const output = await runToolForSession(
    runtime,
    backendName,
    args,
    sessionID,
    slowBackend ? 120_000 : undefined,
  );
  return { output };
}
