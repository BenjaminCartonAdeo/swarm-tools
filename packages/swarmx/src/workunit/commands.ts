/**
 * Actor-checked mission commands over the fixed-purpose WorkUnit store APIs.
 *
 * Coordinator commands require the mission owner session; worker submit requires the
 * bound worker session. Raw `transitionWorkUnit` is never exposed here.
 *
 * Actor checks live in `./commands/actors.ts`, the review effect plan in
 * `./commands/review-plan.ts` and the reconcile/settle loop in
 * `./commands/reconcile.ts`. This module keeps the command composition and its
 * public surface.
 */
import type { DatabaseAdapter } from "swarm-mail";
import { drainWorkUnitEffects } from "./effects.js";
import { forceMissionClose } from "./effects.js";
import { orphanUnitEffects } from "./effects/runner.js";
import { emitDecision, type SessionEventSink } from "../session-events.js";
import type { FailureClass } from "./failure-class.js";
import { buildLockName, releaseWorkUnitLock } from "./locks.js";
import { failActiveWorkUnit } from "./store/unit.js";
import {
  assignCell as assignMissionCell,
  createMission,
  MissionConflictError,
  recordRetryCause as recordMissionRetryCause,
  releaseAssignment as releaseMissionAssignment,
} from "./mission.js";
import type { Mission, WorkUnit } from "./schema.js";
import { createMissionAccess, MissionActorError, requireCoordinator, requireWorker } from "./commands/actors.js";
import { canonicalJson, isRecord, sha256 } from "./commands/json.js";
import { createReconciler } from "./commands/reconcile.js";
import { reviewEffectPlan, reviewFenceOffset } from "./commands/review-plan.js";
import type { MissionActor, MissionCommands, MissionCommandsOptions, ReviewInput, ReviewResult } from "./commands/types.js";
import {
  MissionNotDrainedError,
  amendWorkUnitCompletion,
  applyReviewDecision,
  beginMissionClose,
  beginReviewWorkUnit,
  bindWorkUnit,
  cancelSubmittedWorkUnit,
  cascadeMissionClose,
  effectiveCompletionFiles,
  escalateMissionCloseIntent,
  failDispatch,
  FenceConflictError,
  finishMissionClose,
  getWorkUnit,
  insertReviewEffects,
  MissionClosedError,
  recordReviewIntent,
  reserveWorkUnit,
  RetryNotAllowedError,
  retryWorkUnit,
  setMissionConsolidation,
  startPublishing,
  submitWorkUnit,
} from "./store.js";

export { effectiveCompletionFiles };
export { MissionActorError } from "./commands/actors.js";

declare module "./commands/types.js" {
  interface MissionCommands {
    failTransient(
      actor: MissionActor,
      input: { unitId: string; fence: number; failureClass: FailureClass; reason: string },
    ): Promise<WorkUnit>;
    failEnvironmentBlocked(
      actor: MissionActor,
      input: { unitId: string; fence: number; reason: string; environment: string },
    ): Promise<WorkUnit>;
  }
}
export { canonicalJson } from "./commands/json.js";
export { ReviewPayloadError, ReviewReceiptRequiredError, reviewEffectPlan } from "./commands/review-plan.js";
export { DEFAULT_RECONCILE_MAX_ATTEMPTS } from "./commands/reconcile.js";
export type {
  DispatchOutcome,
  MissionActor,
  MissionCommands,
  MissionCommandsOptions,
  ReconcileEffectReport,
  ReconcileLeaseReport,
  ReconcileMissionReport,
  ReconcileMode,
  ReconcileOutcome,
  ReconcileProjectionDrift,
  ReconcileProjectionReport,
  ReconcileReport,
  ReconcileUnitReport,
  ReviewInput,
  ReviewResult,
  ReviewStatus,
} from "./commands/types.js";

export function createMissionCommands(
  db: DatabaseAdapter,
  opts: MissionCommandsOptions & { readonly sessionEvents?: SessionEventSink },
): MissionCommands {
  const { ownedMission, ownedUnit } = createMissionAccess(db);

  /**
   * Fails the live unit and orphans its effects. The same CAS clears the lease so
   * the reaper can never emit a late `lease_expired` for this failure.
   */
  async function clearUnitLease(
    unit: WorkUnit,
    input: { fence: number; failureClass: FailureClass; reason: string; environment?: string; errorJson: string },
  ): Promise<WorkUnit> {
    const failed = await failActiveWorkUnit(db, {
      unitId: unit.id,
      fence: input.fence,
      failureClass: input.failureClass,
      reason: input.reason,
      errorJson: input.errorJson,
      ...(input.environment === undefined ? {} : { environment: input.environment }),
    });
    try {
      await orphanUnitEffects(db, unit.id, input.reason);
    } catch {
      // swarmx: intentional-swallow the unit is already FAILED; effects orphaned best-effort
    }
    return failed;
  }

  /** Releases the project build/cleanup lock held by this unit's call token (best-effort). */
  async function releaseUnitLockHost(unit: WorkUnit): Promise<void> {
    try {
      const lock = await db.query<{ fence: number }>(
        "SELECT fence FROM swarmx_locks WHERE name = ? AND token = ?",
        [buildLockName(unit.project), unit.call_id],
      );
      const row = lock.rows[0];
      if (row !== undefined) {
        await releaseWorkUnitLock(db, {
          name: buildLockName(unit.project),
          token: unit.call_id,
          fence: Number(row.fence),
        });
      }
    } catch {
      // swarmx: intentional-swallow lock release is best-effort on dispatch failure
    }
  }

  async function failUnit(
    actor: MissionActor,
    input: {
      unitId: string;
      fence: number;
      failureClass: FailureClass;
      reason: string;
      environment?: string;
    },
  ): Promise<WorkUnit> {
    const { unit, mission } = await ownedUnit(actor, input.unitId);
    const errorJson = canonicalJson({
      failure_class: input.failureClass,
      reason: input.reason,
      ...(input.environment === undefined ? {} : { environment: input.environment }),
      ...(input.failureClass === "environment_blocked" ? { retry: 0 } : {}),
    });
    const failed = await clearUnitLease(unit, {
      fence: input.fence,
      failureClass: input.failureClass,
      reason: input.reason,
      errorJson,
      ...(input.environment === undefined ? {} : { environment: input.environment }),
    });
    await releaseUnitLockHost(unit);
    emitDecision(opts.sessionEvents, {
      sessionID: actor.sessionId,
      epicID: unit.cell_id ?? mission.epic_id ?? "",
      decisionType: "dispatch_failed",
      code: input.failureClass === "environment_blocked" ? "environment_blocked" : "dispatch_failed",
      correlationId: unit.call_id,
      payload: {
        unit_id: unit.id,
        failure_class: input.failureClass,
        reason: input.reason,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
      },
    });
    return failed;
  }

  async function drain(unitId: string): Promise<void> {
    const ports = opts.ports?.();
    if (ports !== undefined) await drainWorkUnitEffects(db, { unitId, host: opts.host, ports });
  }

  const { settleEffects, reconcile, reconcileMission, listEffects } = createReconciler({ db, drain, ownedMission });

  async function bindWorker(actor: MissionActor, input: { unitId: string; unitFence: number; workerSessionId: string; workerAgent: string }) {
    await ownedUnit(actor, input.unitId);
    try {
      return await bindWorkUnit(db, {
        unitId: input.unitId, expectedState: "RESERVED", unitFence: input.unitFence,
        workerSessionId: input.workerSessionId, workerAgent: input.workerAgent,
      });
    } catch (error) {
      if (!(error instanceof FenceConflictError)) throw error;
      // A concurrent bind for the exact same worker identity already won: idempotent success.
      const current = await getWorkUnit(db, input.unitId);
      if (
        current?.state === "BOUND" &&
        current.worker_session === input.workerSessionId &&
        current.worker_agent === input.workerAgent
      ) return current;
      throw error;
    }
  }

  async function beginReview(actor: MissionActor, input: { unitId: string; reviewDiffHash?: string }): Promise<WorkUnit> {
    const { unit } = await ownedUnit(actor, input.unitId);
    if (unit.state === "IN_REVIEW" && unit.review_by === actor.sessionId) {
      if (input.reviewDiffHash !== undefined && unit.review_diff_hash !== input.reviewDiffHash) {
        throw new FenceConflictError(unit.id, "SUBMITTED", unit.fence);
      }
      return unit;
    }
    return beginReviewWorkUnit(db, {
      unitId: unit.id, unitFence: unit.fence, reviewBy: actor.sessionId, reviewDiffHash: input.reviewDiffHash ?? null,
    });
  }

  async function review(actor: MissionActor, input: ReviewInput): Promise<ReviewResult> {
    const { unit: initial } = await ownedUnit(actor, input.unitId);
    // Validate the receipt rules before any write.
    reviewEffectPlan({ ...initial, review_by: actor.sessionId }, input);
    const unit = initial.state === "SUBMITTED" ? await beginReview(actor, input) : initial;
    const offset = reviewFenceOffset[unit.state];
    if (offset === undefined || unit.review_by !== actor.sessionId) throw new FenceConflictError(unit.id, "IN_REVIEW", unit.fence);
    const reviewFence = unit.fence - offset;
    const plan = reviewEffectPlan({ ...unit, fence: reviewFence }, input);
    await recordReviewIntent(db, { unitId: unit.id, reviewFence, intent: plan.intent });
    await insertReviewEffects(db, { unitId: unit.id, reviewFence, effects: plan.effects });
    let current = await applyReviewDecision(db, { unitId: unit.id, reviewFence, decision: plan.decision });
    if (current.state === "APPROVED") current = await startPublishing(db, { unitId: unit.id, unitFence: current.fence });
    if (current.state === "PUBLISHING" || current.state === "RETURNING") {
      current = (await settleEffects(unit.id)).unit;
    }
    return { unit: (await getWorkUnit(db, unit.id)) ?? current, effects: await listEffects(unit.id) };
  }

  async function close(actor: MissionActor, missionPk: string, intent: "finish" | "cancel" | "abandon", reason?: string): Promise<Mission> {
    let mission = await ownedMission(actor, missionPk);
    if (mission.state === "OPEN") {
      mission = await beginMissionClose(db, {
        missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId, intent,
        ...(reason === undefined ? {} : { reason }), actor: actor.sessionId,
      });
    }
    if (mission.state !== "CLOSING") return mission;
    if (intent !== "finish" && mission.close_intent === "finish") {
      mission = await escalateMissionCloseIntent(db, {
        missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId, intent,
        ...(reason === undefined ? {} : { reason }), actor: actor.sessionId,
      });
    }
    const fence = { missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId };
    if (intent === "finish") return finishMissionClose(db, fence);
    await cascadeMissionClose(db, { ...fence, intent });
    try {
      return await finishMissionClose(db, fence);
    } catch (error) {
      if (!(error instanceof MissionNotDrainedError)) throw error;
      // A unit stuck in PUBLISHING on a failed mandatory effect is not cascaded
      // (its work may still land), so the plain finish refuses forever. Retry as
      // a forced close, which fails exactly those evidenced units; if the guard
      // refuses (a live effect may still land), the original refusal stands.
      try {
        return await forceMissionClose(db, fence);
      } catch {
        throw error;
      }
    }
  }

  return {
    async reserve(actor, input) {
      requireCoordinator(actor);
      const result = await db.query("SELECT id FROM swarmx_missions WHERE project = ? AND mission_id = ?", [input.project, input.missionId]);
      const row: unknown = result.rows[0];
      if (!isRecord(row) || typeof row.id !== "string") throw new MissionClosedError(input.missionId);
      await ownedMission(actor, row.id);
      return reserveWorkUnit(db, { ...input, sessionId: actor.sessionId });
    },
    async settleDispatch(actor, input) {
      if (input.outcome.ok) {
        return bindWorker(actor, {
          unitId: input.unitId, unitFence: input.unitFence,
          workerSessionId: input.outcome.workerSessionId, workerAgent: input.outcome.workerAgent,
        });
      }
      await ownedUnit(actor, input.unitId);
      return failDispatch(db, { unitId: input.unitId, unitFence: input.unitFence, errorJson: canonicalJson(input.outcome.error) });
    },
    bindWorker,
    async failTransient(actor, input) {
      return failUnit(actor, { ...input });
    },
    async failEnvironmentBlocked(actor, input) {
      return failUnit(actor, {
        unitId: input.unitId,
        fence: input.fence,
        failureClass: "environment_blocked",
        reason: input.reason,
        environment: input.environment,
      });
    },
    async submit(actor, input) {
      requireWorker(actor, "Submit requires the bound worker actor");
      const unit = await getWorkUnit(db, input.unitId);
      if (unit === null) throw new FenceConflictError(input.unitId, "BOUND", -1);
      if (unit.worker_session !== null && unit.worker_session !== actor.sessionId) {
        throw new MissionActorError(`Worker ${actor.sessionId} is not bound to WorkUnit ${unit.id}`);
      }
      const evidenceJson = canonicalJson(input.evidence);
      return submitWorkUnit(db, {
        unitId: input.unitId, workerSessionId: actor.sessionId, evidenceJson,
        evidenceHash: sha256(evidenceJson), diffHash: sha256(input.diff ?? ""),
      });
    },
    async brokerSubmit(actor, input) {
      // Coordinator owns the mission through ownedUnit; the broker worker never
      // ran swarm_complete, so the coordinator submits the captured result.
      const { unit } = await ownedUnit(actor, input.unitId);
      if (unit.worker_agent === null) {
        throw new FenceConflictError(unit.id, "BOUND", unit.fence);
      }
      const evidenceJson = canonicalJson(input.evidence);
      const evidenceHash = sha256(evidenceJson);
      const diffHash = sha256("");
      if (unit.state !== "BOUND") {
        // Identical replay of an already submitted broker result is idempotent.
        if (unit.state === "SUBMITTED" && unit.evidence_hash === evidenceHash && unit.evidence_json === evidenceJson) {
          return submitWorkUnit(db, {
            unitId: unit.id, workerSessionId: unit.worker_session ?? actor.sessionId,
            evidenceJson, evidenceHash, diffHash,
          });
        }
        throw new FenceConflictError(unit.id, "BOUND", unit.fence);
      }
      return submitWorkUnit(db, {
        unitId: unit.id, workerSessionId: unit.worker_session ?? actor.sessionId,
        evidenceJson, evidenceHash, diffHash,
      });
    },
    beginReview,
    review,
    reconcile,
    reconcileMission,
    cancel: (actor, input) => close(actor, input.missionPk, "cancel", input.reason),
    abandon: (actor, input) => close(actor, input.missionPk, "abandon", input.reason),
    finish: (actor, input) => close(actor, input.missionPk, "finish", input.reason),
    async retry(actor, input) {
      const { unit } = await ownedUnit(actor, input.priorUnitId);
      if (unit.state !== "CHANGES_REQUESTED" || input.workerAgent.trim().length === 0) {
        throw new RetryNotAllowedError(input.priorUnitId);
      }
      return retryWorkUnit(db, { ...input, sessionId: actor.sessionId });
    },
    async assignCell(actor, input) {
      const mission = await ownedMission(actor, input.missionPk);
      if (mission.state !== "OPEN") throw new MissionClosedError(input.missionPk);
      return assignMissionCell(db, {
        project: mission.project, cellId: input.cellId, missionPk: mission.id, agent: input.agent, ownerSessionId: actor.sessionId,
      });
    },
    async releaseAssignment(actor, input) {
      const mission = await ownedMission(actor, input.missionPk);
      return releaseMissionAssignment(db, {
        project: mission.project, cellId: input.cellId, missionPk: mission.id, ownerSessionId: actor.sessionId,
      });
    },
    async amendCompletion(actor, input) {
      requireWorker(actor, "Amendment requires the bound worker actor");
      const unit = await getWorkUnit(db, input.unitId);
      if (unit === null) throw new FenceConflictError(input.unitId, "SUBMITTED", -1);
      if (unit.worker_session !== actor.sessionId || unit.worker_agent === null) {
        throw new MissionActorError(`Worker ${actor.sessionId} is not bound to WorkUnit ${unit.id}`);
      }
      if (unit.state !== "SUBMITTED") throw new FenceConflictError(unit.id, "SUBMITTED", unit.fence);
      return amendWorkUnitCompletion(db, {
        unitId: unit.id, expectedFence: unit.fence, workerSessionId: actor.sessionId, workerAgentId: unit.worker_agent,
        amendmentJson: JSON.stringify({
          version: 1, filesTouched: input.filesTouched, reason: input.reason, amendedAt: Date.now(),
          workerSessionId: actor.sessionId, workerAgentId: unit.worker_agent,
        }),
      });
    },
    async cancelCompletion(actor, input) {
      const { unit } = await ownedUnit(actor, input.unitId);
      if (unit.state === "CANCELLED" && unit.reason === input.reason) return unit;
      // A RESERVED unit never bound and a BOUND unit whose worker never
      // submitted are both stale attempts: the coordinator must be able to free
      // the cell instead of abandoning the whole mission.
      if (
        unit.state !== "SUBMITTED" &&
        unit.state !== "RESERVED" &&
        unit.state !== "BOUND" &&
        unit.state !== "IN_REVIEW"
      ) {
        throw new FenceConflictError(unit.id, "SUBMITTED", unit.fence);
      }
      return cancelSubmittedWorkUnit(db, {
        unitId: unit.id, unitFence: unit.fence, reason: input.reason, expectedState: unit.state,
      });
    },
    async setConsolidation(actor, input) {
      const mission = await ownedMission(actor, input.missionPk);
      if (mission.state !== "OPEN") throw new MissionClosedError(input.missionPk);
      return setMissionConsolidation(db, {
        missionPk: mission.id, expectedFence: input.expectedFence, ownerSessionId: actor.sessionId,
        consolidationJson: input.consolidation === null ? null : canonicalJson(input.consolidation),
      });
    },
    async setBudget(actor, input) {
      requireCoordinator(actor);
      if (input.sessionId !== actor.sessionId) throw new MissionActorError(`Session ${actor.sessionId} cannot budget session ${input.sessionId}`);
      const live = await db.query(
        "SELECT id FROM swarmx_missions WHERE project = ? AND session_id = ? AND state IN ('OPEN', 'CLOSING') LIMIT 1",
        [input.project, input.sessionId],
      );
      if (live.rows.length > 0) throw new MissionConflictError(input.project, input.sessionId);
      return createMission(db, { project: input.project, sessionId: input.sessionId, mode: input.mode, budgetPolicy: input.budgetPolicy });
    },
    async recordRetryCause(actor, input) {
      for (let attempt = 0; ; attempt += 1) {
        const mission = await ownedMission(actor, input.missionPk);
        try {
          return await recordMissionRetryCause(db, { missionPk: mission.id, expectedFence: Number(mission.fence), cause: input.cause });
        } catch (error) {
          if (attempt >= 4 || !(error instanceof Error) || error.name !== "MissionFenceConflictError") throw error;
        }
      }
    },
  };
}
