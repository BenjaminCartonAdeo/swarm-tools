/** Native-scope helpers shared by the review backend and feedback paths. */
import { createHash } from "node:crypto";

import { LocalToolError } from "../../types";
import type { SwarmxRuntime, ToolExecuteContextLike } from "../../types";
import { listUnits } from "../../workunit/mission";
import { blockReview, effectiveCompletionFiles, ensureReviewDeadline } from "../../workunit/store";
import { nativeConflict, requireStringInput } from "../errors";
import {
  latestCellUnit,
  nativeEvidence,
  requireOpenNativeMission,
  resolveProjectRoot,
  validateProjectFiles,
  validateProjectRoot,
} from "../runtime";
import { checkScopedReviewDiff, samePaths, scopedDiffFailureMessage } from "./diff";

export async function validateReviewScope(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const projectRoot = await validateProjectRoot(runtime, "swarm_review", input.project_key);
  return validateProjectFiles(runtime, "swarm_review", input, projectRoot);
}

/**
 * Fills `swarm_review`'s file list from the worker evidence when the caller
 * omits it (Task 14). An explicit list still wins; when it differs from the
 * evidence the coordinator gets a warning and no native review is recorded,
 * because the receipt binds to the evidence files.
 */
export async function prepareReviewArgs(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  explicitFiles: boolean,
): Promise<{ args: Record<string, unknown>; warnings: string[]; recordReview: boolean }> {
  const scope = await requireOpenNativeMission(runtime, context, "swarm_review");
  const taskID = requireStringInput("swarm_review", args, "task_id");
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidenceFiles = unit === undefined ? [] : effectiveCompletionFiles(unit);
  if (!explicitFiles) {
    return { args: { ...args, files_touched: evidenceFiles }, warnings: [], recordReview: true };
  }
  const filesTouched = args.files_touched as string[];
  if (unit === undefined || samePaths(evidenceFiles, filesTouched)) {
    return { args, warnings: [], recordReview: true };
  }
  if (unit !== undefined && unit.state === "IN_REVIEW") {
    await blockReview(scope.runtime.db, {
      unitId: unit.id,
      expectedFence: unit.fence,
      reasonCode: "review_blocked",
      reason: `files_touched differs from the worker evidence: ${evidenceFiles.join(", ") || "(none)"}`,
    }).catch(() => undefined); // swarmx: intentional-swallow best-effort review block; the scope error below is the primary failure
  }
  return {
    args,
    warnings: [
      `files_touched differs from the worker evidence: ${evidenceFiles.join(", ") || "(none)"}; native review was not recorded`,
    ],
    recordReview: false,
  };
}

export async function recordNativeScopedReview(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
  output: unknown,
): Promise<void> {
  const scope = await requireOpenNativeMission(runtime, context, "swarm_review");
  const projectRoot = await resolveProjectRoot("swarm_review", runtime);
  if (projectRoot === undefined) {
    throw new LocalToolError("swarm_review", "runtime_unavailable", "active project root is not wired");
  }
  const taskID = requireStringInput("swarm_review", args, "task_id");
  const epicID = requireStringInput("swarm_review", args, "epic_id");
  const filesTouched = args.files_touched as string[];
  const check = checkScopedReviewDiff("swarm_review", output, filesTouched, projectRoot);
  if (!check.ok) {
    const blocked = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
    if (blocked !== undefined && blocked.state === "IN_REVIEW") {
      await blockReview(scope.runtime.db, {
        unitId: blocked.id,
        expectedFence: blocked.fence,
        reasonCode: "review_blocked",
        reason: `scope check failed: ${check.missing}`,
      }).catch(() => undefined); // swarmx: intentional-swallow best-effort review block; the scope error below is the primary failure
    }
    throw new LocalToolError("swarm_review", "conflict", `${scopedDiffFailureMessage(check.missing)} (${check.missing})`);
  }
  // An empty diff is recorded so the review can still be concluded as
  // needs_changes, but it is never treated as doc-only evidence: the approval
  // path (effects.ts/review-plan.ts) refuses it without a verification receipt.
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), taskID);
  const evidence = unit === undefined ? undefined : nativeEvidence(unit);
  if (
    unit === undefined ||
    evidence === undefined ||
    (unit.state !== "SUBMITTED" && unit.state !== "IN_REVIEW") ||
    evidence.epicID !== epicID ||
    !samePaths(effectiveCompletionFiles(unit), filesTouched)
  ) {
    if (unit !== undefined && unit.state === "IN_REVIEW") {
      await blockReview(scope.runtime.db, {
        unitId: unit.id,
        expectedFence: unit.fence,
        reasonCode: "review_blocked",
        reason: "review scope does not match the completion submission",
      }).catch(() => undefined); // swarmx: intentional-swallow best-effort review block; the scope error below is the primary failure
    }
    throw new LocalToolError(
      "swarm_review",
      "conflict",
      "review requires the assigned worker's matching completion submission and file list",
    );
  }
  try {
    const opened = await scope.runtime.commands.beginReview(
      { kind: "coordinator", sessionId: scope.sessionID },
      { unitId: unit.id, reviewDiffHash: createHash("sha256").update(check.diff).digest("hex") },
    );
    await ensureReviewDeadline(scope.runtime.db, opened);
  } catch (error) {
    throw nativeConflict("swarm_review", error);
  }
}
