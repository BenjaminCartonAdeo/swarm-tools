/** Approval and feedback effect paths for `swarm_review_feedback`. */
import { createHash } from "node:crypto";

import { runLocalVerification } from "../../local-verification";
import { canonicalAgentID, SWARM_WORKER_AGENT_ID } from "../../roster";
import { emitDecision } from "../../session-events";
import { LocalToolError } from "../../types";
import type {
  ConsolidationState,
  SwarmxRuntime,
  ToolExecuteContextLike,
  ToolExecuteResult,
} from "../../types";
import { listUnits } from "../../workunit/mission";
import { blockReview, effectiveCompletionFiles, recordWaiver } from "../../workunit/store";
import { withReviewDecisionLock } from "../budget";
import { nativeConsolidation } from "../consolidation";
import { nativeConflict, requireStringInput } from "../errors";
import type { VerificationGateReceipt } from "../errors";
import {
  latestCellUnit,
  loadRosterEntries,
  nativeEvidence,
  requireOpenNativeMission,
  runToolForSession,
  validateProjectRoot,
} from "../runtime";
import { checkScopedReviewDiff, EMPTY_DIFF_HASH, isDocOnlyPath, scopedDiffFailureMessage } from "./diff";
import { decisionTypeFor, resolveReviewVerdict } from "./verdict";

/**
 * Honest `review_unavailable` failure detail.
 *
 * States only what was actually persisted: the recorded waiver (or its
 * absence) and the real outcome of the REVIEW_BLOCKED transition. It never
 * claims the unit is blocked when that write failed.
 */
export function formatReviewUnavailableMessage(input: {
  /** Error message from the failed review backend call. */
  message: string;
  /** Recorded waiver id, or null when the waiver write failed. */
  waiverId: string | null;
  /** Error message from the failed REVIEW_BLOCKED transition, or null when it succeeded. */
  blockError: string | null;
}): string {
  const waiver = input.waiverId === null
    ? "no waiver could be recorded"
    : `waiver ${input.waiverId} recorded`;
  const block = input.blockError === null
    ? "the unit is REVIEW_BLOCKED"
    : `the unit could NOT be marked REVIEW_BLOCKED (${input.blockError}) and remains IN_REVIEW - run reconcile`;
  return `review_unavailable: the review backend is unavailable (${input.message}); ${waiver}; ${block}`;
}

export async function executeReviewFeedback(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const native = await requireOpenNativeMission(runtime, context, "swarm_review_feedback");
  const nativeKey = [native.projectID, native.sessionID].map(encodeURIComponent).join(":");
  return withReviewDecisionLock(nativeKey, () => executeNativeReviewFeedback(runtime, context, args));
}

export async function executeNativeReviewFeedback(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const tool = "swarm_review_feedback";
  const scope = await requireOpenNativeMission(runtime, context, tool);
  await validateProjectRoot(runtime, tool, args.project_key);
  const taskID = requireStringInput(tool, args, "task_id");
  const status = requireStringInput(tool, args, "status");
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidence = unit === undefined ? undefined : nativeEvidence(unit);
  // Task 14: the bound worker is the default reviewer identity; an explicit
  // worker_id that disagrees with the receipt still fails the check below.
  const explicitWorkerID = typeof args.worker_id === "string" && args.worker_id.length > 0
    ? args.worker_id
    : undefined;
  const workerID = explicitWorkerID ?? unit?.worker_agent ?? evidence?.workerAgentName;
  if (workerID === undefined) {
    throw new LocalToolError(tool, "invalid_input", "worker_id is required when the mission has no bound worker");
  }
  if (
    unit === undefined ||
    evidence === undefined ||
    unit.state !== "IN_REVIEW" ||
    unit.review_by !== scope.sessionID ||
    (workerID !== unit.worker_agent && workerID !== evidence.workerAgentName)
  ) {
    throw new LocalToolError(tool, "conflict", "a complete scoped review receipt is required before feedback");
  }
  const files = effectiveCompletionFiles(unit);
  let diff = "";
  if (files.length > 0) {
    const currentDiff = await runToolForSession(
      runtime,
      "swarm_review",
      { project_key: evidence.projectPath, epic_id: evidence.epicID, task_id: taskID, files_touched: files },
      scope.sessionID,
      120_000,
    );
    const check = checkScopedReviewDiff(tool, currentDiff, files, evidence.projectPath);
    if (!check.ok) throw new LocalToolError(tool, "conflict", scopedDiffFailureMessage(check.missing));
    diff = check.diff;
  }
  const diffHash = createHash("sha256").update(diff).digest("hex");
  if (unit.review_diff_hash === null || unit.review_diff_hash !== diffHash) {
    throw new LocalToolError(tool, "conflict", "the diff changed after review; request a fresh review before feedback");
  }
  const docOnly = files.length > 0 && files.every(isDocOnlyPath);
  const emptyDiff = diffHash === EMPTY_DIFF_HASH;
  // The verdict is the review decision; `status` stays accepted for compatibility.
  const verdict = resolveReviewVerdict(status, typeof args.verdict === "string" ? args.verdict : undefined);
  const approval = verdict === "approved";
  let verification = evidence.verification;
  // Empty diffs and non-doc work need a verification receipt. For an empty
  // diff we never synthesize one: approval requires an explicit receipt even
  // for doc-only paths. A doc-only review with a real non-empty diff may
  // still be approved unverifiable.
  if (approval && verification === undefined && !docOnly && !emptyDiff) {
    const local = runLocalVerification(evidence.projectPath, files);
    if (local.passed) {
      verification = { passed: true, summary: local.summary, steps: local.steps, recordedAt: Date.now() } as unknown as VerificationGateReceipt;
    }
  }
  if (approval && verification === undefined && (!docOnly || emptyDiff)) {
    throw new LocalToolError(tool, "conflict", "a completion verification receipt is required before review approval");
  }
  const unverifiable = approval && verification === undefined;
  const workerSessionID = unit.worker_session ?? undefined;
  scope.runtime.createEffectPorts({
    runTool: (name, toolArgs) =>
      name === "swarm_complete" && workerSessionID !== undefined
        ? runToolForSession(runtime, name, toolArgs, workerSessionID, 120_000, evidence.projectPath)
        : runToolForSession(runtime, name, toolArgs, scope.sessionID, 120_000),
  } as Pick<SwarmxRuntime, "runTool">);
  let result;
  try {
    result = await scope.runtime.commands.review({ kind: "coordinator", sessionId: scope.sessionID }, {
      unitId: unit.id,
      status: verdict,
      verdict,
      ...(approval && verification !== undefined
        ? { receipt: { verification, diff_hash: diffHash, files_touched: files } }
        : {}),
      ...(verdict === "needs_changes" ? { feedback: args.issues ?? [] } : {}),
      ...(verdict === "rejected" && typeof args.reason === "string" ? { reason: args.reason } : {}),
      summary: evidence.summary,
      projectPath: evidence.projectPath,
      completionArgs: {
        project_key: evidence.projectPath,
        start_time: evidence.startTime,
        files_touched: files,
        skip_review: true,
        // Swarmx already recorded the verification receipt before approval;
        // the backend completion only closes the cell and must not re-run the
        // plugin verification gate in the coordinator's checkout.
        skip_verification: true,
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // A review backend that cannot record the decision must not leave the
    // review silently open: block it as REVIEW_UNAVAILABLE and trace an
    // explicit waiver. The waiver documents the outage; it never approves.
    const current = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
    if (current !== undefined && current.state === "IN_REVIEW") {
      // The waiver is the trace of the outage; if even that write fails, the
      // REVIEW_BLOCKED transition below still bounds the review.
      let waiverId: string | null = null;
      try {
        waiverId = (await recordWaiver(scope.runtime.db, {
          missionPk: scope.mission.id,
          unitId: current.id,
          cellId: taskID,
          kind: "review_unavailable",
          reason: message,
          actor: scope.sessionID,
        })).waiver_id;
      } catch {
        waiverId = null;
      }
      let blockError: string | null = null;
      try {
        await blockReview(scope.runtime.db, {
          unitId: current.id,
          expectedFence: current.fence,
          reasonCode: "review_unavailable",
          reason: message.slice(0, 500),
        });
      } catch (error) {
        // Not swallowed: the message below reports that the unit stayed in
        // review instead of claiming it is REVIEW_BLOCKED.
        blockError = error instanceof Error ? error.message : String(error);
      }
      throw new LocalToolError(
        tool,
        "runtime_unavailable",
        formatReviewUnavailableMessage({ message, waiverId, blockError }),
      );
    }
    throw nativeConflict(tool, error);
  }
  const effect = result.effects.find((candidate) =>
    candidate.kind === (approval ? "backend_complete" : "backend_feedback"));
  const approvalWarning = unverifiable
    ? "Verification receipt unavailable; approved without a verification receipt (documentation/assets only)."
    : undefined;
  emitDecision(runtime.sessionEvents, {
    sessionID: scope.sessionID,
    epicID: evidence.epicID,
    decisionType: decisionTypeFor(verdict),
    payload: { task_id: taskID, status: verdict, verdict, unverifiable, diff_hash: diffHash },
  });
  let consolidation: ConsolidationState | undefined;
  let consolidationError: string | undefined;
  if (approval && result.unit.state === "DONE") {
    try {
      // Native assignments hold the canonical roster id the dispatch gate binds against.
      const roster = await loadRosterEntries(tool, runtime, context);
      const consolidationAgent = canonicalAgentID(roster, SWARM_WORKER_AGENT_ID);
      if (consolidationAgent === undefined) {
        throw new LocalToolError(
          tool,
          "runtime_unavailable",
          `no roster agent matches ${SWARM_WORKER_AGENT_ID}; consolidation cannot be assigned`,
        );
      }
      consolidation = await nativeConsolidation(runtime, scope, {
        taskID, epicID: evidence.epicID, files, agentID: consolidationAgent,
      });
    } catch (error) {
      consolidationError = error instanceof Error ? error.message : String(error);
    }
    if (consolidation !== undefined) {
      emitDecision(runtime.sessionEvents, {
        sessionID: scope.sessionID,
        epicID: consolidation.epicID,
        decisionType: consolidation.status === "completed" ? "consolidation_completed" : "consolidation_ready",
        payload: { cell_id: consolidation.cellID, status: consolidation.status },
      });
    }
  }
  return {
    output: {
      unit_state: result.unit.state,
      verdict,
      ...(effect === undefined ? {} : { effect: { kind: effect.kind, state: effect.state, operation_id: effect.operation_id } }),
      ...(approval
        ? {
            approval_evidence: {
              diff_hash: diffHash,
              ...(verification === undefined ? {} : { verification }),
              status: verdict,
              ...(approvalWarning === undefined ? {} : { warning: approvalWarning }),
            },
          }
        : {}),
      ...(consolidation === undefined
        ? {}
        : {
            consolidation: {
              status: consolidation.status,
              cell_id: consolidation.cellID,
              ...(consolidation.prompt === undefined ? {} : { prompt: consolidation.prompt }),
            },
          }),
      ...(consolidationError === undefined ? {} : { consolidation_error: consolidationError }),
      ...(unverifiable ? { warning: approvalWarning } : {}),
    },
    content: approval
      ? result.unit.state === "DONE"
        ? `Cell ${taskID} approved and finalized.${unverifiable ? " Warning: verification receipt unavailable." : ""}`
        : `Cell ${taskID} approved; completion effect is ${effect?.state ?? "pending"}.`
      : `Review feedback recorded for ${taskID}.`,
  };
}
