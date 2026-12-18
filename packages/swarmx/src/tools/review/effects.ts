/** Approval and feedback effect paths for `swarm_review_feedback`. */
import { createHash } from "node:crypto";

import { runLocalVerification } from "../../local-verification";
import { SWARM_WORKER_AGENT_ID } from "../../roster";
import { emitDecision } from "../../session-events";
import { LocalToolError } from "../../types";
import type {
  ConsolidationState,
  SwarmxRuntime,
  ToolExecuteContextLike,
  ToolExecuteResult,
} from "../../types";
import { listUnits } from "../../workunit/mission";
import { effectiveCompletionFiles } from "../../workunit/store";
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
      const consolidationAgent = (await loadRosterEntries(tool, runtime, context)).find(
        (agent) => agent.id === SWARM_WORKER_AGENT_ID || agent.name === SWARM_WORKER_AGENT_ID,
      )?.id ?? SWARM_WORKER_AGENT_ID;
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
