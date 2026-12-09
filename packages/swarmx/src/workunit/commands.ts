/**
 * Actor-checked mission commands over the fixed-purpose WorkUnit store APIs.
 *
 * Coordinator commands require the mission owner session; worker submit requires the
 * bound worker session. Raw `transitionWorkUnit` is never exposed here.
 */
import { createHash } from "node:crypto";
import type { DatabaseAdapter } from "swarm-mail";
import { drainWorkUnitEffects, type EffectHostIdentity, type WorkUnitEffectPorts } from "./effects.js";
import {
  assignCell as assignMissionCell, type AssignmentRow, createMission, getMissionByPk, listUnits, type MissionBudgetPolicy,
  MissionConflictError, recordRetryCause as recordMissionRetryCause, releaseAssignment as releaseMissionAssignment,
} from "./mission.js";
import type { MissionMode, RetryCauseRecord } from "../types.js";
import type { Mission, WorkUnit, WorkUnitEffect } from "./schema.js";
import { nextActionsForUnit, type NextAction } from "./next-actions.js";
import {
  applyReviewDecision,
  beginMissionClose,
  beginReviewWorkUnit,
  bindWorkUnit,
  cascadeMissionClose,
  escalateMissionCloseIntent,
  failDispatch,
  finalizePublish,
  finalizeReturn,
  finishMissionClose,
  getWorkUnit,
  insertReviewEffects,
  MissionClosedError,
  type ReserveWorkUnitInput,
  reserveWorkUnit,
  type ReviewDecision,
  type ReviewEffectSpec,
  type ReviewIntent,
  recordReviewIntent,
  RetryNotAllowedError,
  retryWorkUnit,
  startPublishing,
  submitWorkUnit,
  FenceConflictError,
  amendWorkUnitCompletion,
  cancelSubmittedWorkUnit,
  effectiveCompletionFiles,
  setMissionConsolidation,
} from "./store.js";

export { effectiveCompletionFiles };

export type MissionActor = { kind: "worker"; sessionId: string } | { kind: "coordinator"; sessionId: string };

export class MissionActorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissionActorError";
  }
}

export class ReviewReceiptRequiredError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} approval requires a verification receipt (unverifiable is limited to doc-only/empty work)`);
    this.name = "ReviewReceiptRequiredError";
  }
}

export class ReviewPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewPayloadError";
  }
}

export type ReviewStatus = "approved" | "unverifiable" | "needs_changes" | "rejected";

export interface ReviewInput {
  unitId: string;
  status: ReviewStatus;
  receipt?: Record<string, unknown>;
  feedback?: unknown;
  reason?: string;
  /** Completion summary forwarded to the backend `summary` (required for approvals). */
  summary?: string;
  completionArgs?: Record<string, unknown>;
  /** Filesystem project path forwarded as backend `project_key` (never the OpenCode project id). */
  projectPath?: string;
}

export interface ReviewResult {
  unit: WorkUnit;
  effects: WorkUnitEffect[];
}

/** One effect as reported by reconcile: kind, settled state, attempt count and error. */
export interface ReconcileEffectReport {
  kind: WorkUnitEffect["kind"];
  state: WorkUnitEffect["state"];
  attempt: number;
  error?: unknown;
}

export type ReconcileOutcome = "completed" | "retry_later" | "needs_human";

/** Result of settling one stuck publish/return unit. */
export interface ReconcileUnitReport {
  unitId: string;
  cellId: string | null;
  stateBefore: WorkUnit["state"];
  stateAfter: WorkUnit["state"];
  effects: ReconcileEffectReport[];
  outcome: ReconcileOutcome;
  nextActions: NextAction[];
}

/** Per-effect attempt ceiling shared by reconcile and the startup drain. */
export const DEFAULT_RECONCILE_MAX_ATTEMPTS = 5;

export type DispatchOutcome =
  | { ok: true; workerSessionId: string; workerAgent: string }
  | { ok: false; error: unknown };

export interface MissionCommands {
  reserve(actor: MissionActor, input: Omit<ReserveWorkUnitInput, "sessionId">): Promise<WorkUnit>;
  settleDispatch(actor: MissionActor, input: { unitId: string; unitFence: number; outcome: DispatchOutcome }): Promise<WorkUnit>;
  bindWorker(actor: MissionActor, input: { unitId: string; unitFence: number; workerSessionId: string; workerAgent: string }): Promise<WorkUnit>;
  submit(actor: MissionActor, input: { unitId: string; evidence: unknown; diff?: string }): Promise<WorkUnit>;
  beginReview(actor: MissionActor, input: { unitId: string; reviewDiffHash?: string }): Promise<WorkUnit>;
  review(actor: MissionActor, input: ReviewInput): Promise<ReviewResult>;
  reconcile(actor: MissionActor, input: { missionPk: string; cellId?: string; maxAttempts?: number }): Promise<ReconcileUnitReport[]>;
  cancel(actor: MissionActor, input: { missionPk: string }): Promise<Mission>;
  finish(actor: MissionActor, input: { missionPk: string }): Promise<Mission>;
  retry(actor: MissionActor, input: { priorUnitId: string; workerAgent: string; callId: string; dispatchToken: string; budgetCharge: number }): Promise<WorkUnit>;
  assignCell(actor: MissionActor, input: { missionPk: string; cellId: string; agent: string }): Promise<AssignmentRow>;
  releaseAssignment(actor: MissionActor, input: { missionPk: string; cellId: string }): Promise<AssignmentRow>;
  amendCompletion(actor: MissionActor, input: { unitId: string; filesTouched: string[]; reason: string }): Promise<WorkUnit>;
  cancelCompletion(actor: MissionActor, input: { unitId: string; reason: string }): Promise<WorkUnit>;
  setConsolidation(actor: MissionActor, input: { missionPk: string; expectedFence: number; consolidation: unknown }): Promise<Mission>;
  setBudget(actor: MissionActor, input: { project: string; sessionId: string; mode: MissionMode; budgetPolicy: MissionBudgetPolicy }): Promise<Mission>;
  recordRetryCause(actor: MissionActor, input: { missionPk: string; cause: RetryCauseRecord }): Promise<Mission>;
}

export interface MissionCommandsOptions {
  host: EffectHostIdentity;
  ports?: () => WorkUnitEffectPorts | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deterministic JSON: object keys sorted, undefined members dropped. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Paths that are documentation or static assets (mirrors the catalog's review exception). */
function isDocOnlyPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.toLowerCase().endsWith(".md")) return true;
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  return segments.includes("assets") || segments.includes("docs");
}

function docOnlyEvidence(unit: WorkUnit): boolean {
  if (unit.evidence_json === null) return false;
  return effectiveCompletionFiles(unit).every((path) => isDocOnlyPath(path));
}

/** Builds the review intent, decision and deterministic effects for an IN_REVIEW unit. */
export function reviewEffectPlan(
  unit: WorkUnit,
  input: ReviewInput,
): { intent: ReviewIntent; decision: ReviewDecision; effects: ReviewEffectSpec[] } {
  const reviewer = unit.review_by ?? "";
  const reviewFence = unit.fence;
  const approval = input.status === "approved" || input.status === "unverifiable";
  if (approval && input.receipt === undefined && !(input.status === "unverifiable" && docOnlyEvidence(unit))) {
    throw new ReviewReceiptRequiredError(unit.id);
  }
  if (input.receipt !== undefined && !isRecord(input.receipt)) throw new ReviewReceiptRequiredError(unit.id);
  const receiptJson = approval && input.receipt !== undefined ? canonicalJson(input.receipt) : null;
  const workerAgent = unit.worker_agent;
  if ((approval || input.status === "needs_changes") && (workerAgent === null || workerAgent.length === 0)) {
    throw new ReviewPayloadError(`WorkUnit ${unit.id} has no bound worker agent for the backend effect`);
  }
  const projectKey = input.projectPath;
  if ((approval || input.status === "needs_changes") && (typeof projectKey !== "string" || projectKey.length === 0)) {
    throw new ReviewPayloadError(`WorkUnit ${unit.id} review requires the project path for the backend effect`);
  }
  if (approval) {
    const summary = input.summary ?? input.completionArgs?.summary;
    if (typeof summary !== "string" || summary.trim().length === 0) {
      throw new ReviewPayloadError(`WorkUnit ${unit.id} approval requires a nonempty completion summary`);
    }
    const operationId = `op:${unit.id}:backend_complete`;
    return {
      intent: { verdict: input.status, reviewer, receiptJson, feedbackJson: null },
      decision: { kind: "approve", verdict: input.status },
      effects: [{
        effectId: `effect:${unit.id}:backend_complete`, kind: "backend_complete", mandatory: true, operationId,
        requestJson: canonicalJson({
          ...input.completionArgs, project_key: projectKey, bead_id: unit.cell_id, agent_name: workerAgent, summary,
        }),
        unitFence: reviewFence + 2,
      }],
    };
  }
  const feedbackJson = canonicalJson(input.feedback ?? null);
  if (input.status === "rejected") {
    return {
      intent: { verdict: "rejected", reviewer, receiptJson: null, feedbackJson },
      decision: { kind: "reject", verdict: "rejected", reason: input.reason ?? "rejected" },
      effects: [],
    };
  }
  return {
    intent: { verdict: "needs_changes", reviewer, receiptJson: null, feedbackJson },
    decision: { kind: "request_changes", verdict: "needs_changes", feedbackJson },
    effects: [{
      effectId: `effect:${unit.id}:backend_feedback`, kind: "backend_feedback", mandatory: true,
      operationId: `op:${unit.id}:backend_feedback`,
      requestJson: canonicalJson({
        project_key: projectKey, task_id: unit.cell_id, worker_id: workerAgent, status: "needs_changes",
        ...(input.feedback === undefined ? {} : {
          issues: typeof input.feedback === "string" ? input.feedback : JSON.stringify(input.feedback),
        }),
      }),
      unitFence: reviewFence + 1,
    }],
  };
}

const reviewFenceOffset: Partial<Record<WorkUnit["state"], number>> = {
  IN_REVIEW: 0, APPROVED: 1, PUBLISHING: 2, DONE: 3, RETURNING: 1, CHANGES_REQUESTED: 2, REJECTED: 1,
};

async function listEffects(db: DatabaseAdapter, unitId: string): Promise<WorkUnitEffect[]> {
  const result = await db.query("SELECT * FROM swarmx_effects WHERE unit_id = ? ORDER BY effect_id", [unitId]);
  return result.rows.flatMap((row) => (isRecord(row) ? [row as unknown as WorkUnitEffect] : []));
}

/**
 * Waits briefly for a concurrent reconciler's in-flight effect claim to settle.
 *
 * The claim CAS already guarantees the backend runs once; waiting means the second
 * reconciler reports the same final state instead of a stale `retry_later`.
 */
async function waitForInFlightClaims(db: DatabaseAdapter, unitId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const effects = await listEffects(db, unitId);
    if (!effects.some((effect) => effect.state === "in_flight")) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function effectError(effect: WorkUnitEffect): unknown {
  if (effect.error_json === null) return undefined;
  try {
    return JSON.parse(effect.error_json);
  } catch {
    return effect.error_json;
  }
}

export function createMissionCommands(db: DatabaseAdapter, opts: MissionCommandsOptions): MissionCommands {
  async function ownedMission(actor: MissionActor, missionPk: string): Promise<Mission> {
    if (actor.kind !== "coordinator") throw new MissionActorError("Coordinator command invoked by a worker actor");
    const mission = await getMissionByPk(db, missionPk);
    if (mission === null) throw new MissionClosedError(missionPk);
    if (mission.session_id !== actor.sessionId) throw new MissionActorError(`Session ${actor.sessionId} does not own mission ${missionPk}`);
    return mission;
  }

  async function ownedUnit(actor: MissionActor, unitId: string): Promise<{ unit: WorkUnit; mission: Mission }> {
    if (actor.kind !== "coordinator") throw new MissionActorError("Coordinator command invoked by a worker actor");
    const unit = await getWorkUnit(db, unitId);
    if (unit === null) throw new FenceConflictError(unitId, "RESERVED", -1);
    return { unit, mission: await ownedMission(actor, unit.mission_pk) };
  }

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

  async function drain(unitId: string): Promise<void> {
    const ports = opts.ports?.();
    if (ports !== undefined) await drainWorkUnitEffects(db, { unitId, host: opts.host, ports });
  }

  /**
   * Drains a publish/return unit's effects, then finalizes it once every mandatory
   * effect succeeded. With `maxAttempts` the drain stops before the backend call when
   * any unsettled effect already reached the attempt ceiling.
   */
  async function settleEffects(
    unitId: string,
    options: { maxAttempts?: number; waitForPeers?: boolean } = {},
  ): Promise<{ unit: WorkUnit; effects: WorkUnitEffect[]; capped: boolean }> {
    const known = await getWorkUnit(db, unitId);
    if (known === null) throw new FenceConflictError(unitId, "PUBLISHING", -1);
    if (known.state !== "PUBLISHING" && known.state !== "RETURNING") {
      return { unit: known, effects: await listEffects(db, unitId), capped: false };
    }
    if (options.waitForPeers === true) await waitForInFlightClaims(db, unitId);
    const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;
    const before = await listEffects(db, unitId);
    // `claimEffect` increments `attempt`; checking before the drain is what stops at the cap.
    const capped = before.some((effect) => effect.state !== "succeeded" && Number(effect.attempt) >= maxAttempts);
    if (!capped) await drain(unitId);
    const effects = capped ? before : await listEffects(db, unitId);
    if (!capped && effects.some((effect) => effect.state === "in_flight")) {
      // A peer reconciler claimed the effect between our pre-check and our drain.
      await waitForInFlightClaims(db, unitId);
    }
    const settledEffects = capped ? before : await listEffects(db, unitId);
    const expected = known.state;
    const targetKind = expected === "PUBLISHING" ? "backend_complete" : "backend_feedback";
    const targetSucceeded = settledEffects.some((effect) => effect.kind === targetKind && effect.state === "succeeded");
    const mandatorySettled = settledEffects
      .filter((effect) => Boolean(effect.mandatory))
      .every((effect) => effect.state === "succeeded");
    let current = (await getWorkUnit(db, unitId)) ?? known;
    if (!capped && current.state === expected && targetSucceeded && mandatorySettled) {
      try {
        current = expected === "PUBLISHING"
          ? await finalizePublish(db, { unitId, unitFence: current.fence })
          : await finalizeReturn(db, { unitId, unitFence: current.fence });
      } catch (error) {
        // A concurrent reconciler finalized first: adopt its state instead of failing.
        const fresh = await getWorkUnit(db, unitId);
        if (fresh === null || fresh.state === expected) throw error;
        current = fresh;
      }
    }
    return { unit: (await getWorkUnit(db, unitId)) ?? current, effects: await listEffects(db, unitId), capped };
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
    return { unit: (await getWorkUnit(db, unit.id)) ?? current, effects: await listEffects(db, unit.id) };
  }

  /** Settles every unit the mission parked in PUBLISHING or RETURNING (latest attempt per cell). */
  async function reconcile(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number },
  ): Promise<ReconcileUnitReport[]> {
    const mission = await ownedMission(actor, input.missionPk);
    const maxAttempts = input.maxAttempts ?? DEFAULT_RECONCILE_MAX_ATTEMPTS;
    const units = (await listUnits(db, mission.id)).filter((unit) =>
      (unit.state === "PUBLISHING" || unit.state === "RETURNING") &&
      (input.cellId === undefined || unit.cell_id === input.cellId));
    const latest = new Map<string, WorkUnit>();
    for (const unit of units) {
      const key = unit.cell_id ?? unit.id;
      const previous = latest.get(key);
      if (previous === undefined || Number(unit.attempt_no) > Number(previous.attempt_no)) {
        latest.set(key, unit);
      }
    }
    const reports: ReconcileUnitReport[] = [];
    for (const unit of [...latest.values()].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id))) {
      const stateBefore = unit.state;
      const settled = await settleEffects(unit.id, { maxAttempts, waitForPeers: true });
      const stateAfter = settled.unit.state;
      const effects: ReconcileEffectReport[] = settled.effects.map((effect) => ({
        kind: effect.kind,
        state: effect.state,
        attempt: Number(effect.attempt),
        ...(effect.error_json === null ? {} : { error: effectError(effect) }),
      }));
      const finalized = stateAfter !== stateBefore && (stateAfter === "DONE" || stateAfter === "CHANGES_REQUESTED");
      const failedMandatory = settled.effects.some((effect) => Boolean(effect.mandatory) && effect.state === "failed_mandatory");
      const exhausted = settled.capped
        || settled.effects.some((effect) => effect.state !== "succeeded" && Number(effect.attempt) >= maxAttempts);
      const outcome: ReconcileOutcome = failedMandatory || exhausted ? "needs_human" : finalized ? "completed" : "retry_later";
      reports.push({
        unitId: unit.id,
        cellId: unit.cell_id,
        stateBefore,
        stateAfter,
        effects,
        outcome,
        nextActions: nextActionsForUnit({ id: unit.id, state: stateAfter, cell_id: unit.cell_id }, effects),
      });
    }
    return reports;
  }

  async function close(actor: MissionActor, missionPk: string, intent: "finish" | "cancel"): Promise<Mission> {
    let mission = await ownedMission(actor, missionPk);
    if (mission.state === "OPEN") {
      mission = await beginMissionClose(db, { missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId, intent });
    }
    if (mission.state !== "CLOSING") return mission;
    if (intent === "cancel" && mission.close_intent === "finish") {
      mission = await escalateMissionCloseIntent(db, {
        missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId, intent,
      });
    }
    const fence = { missionPk, expectedFence: Number(mission.fence), ownerSessionId: actor.sessionId };
    if (intent === "cancel") await cascadeMissionClose(db, { ...fence, intent });
    return finishMissionClose(db, fence);
  }

  return {
    async reserve(actor, input) {
      if (actor.kind !== "coordinator") throw new MissionActorError("Coordinator command invoked by a worker actor");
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
    async submit(actor, input) {
      if (actor.kind !== "worker") throw new MissionActorError("Submit requires the bound worker actor");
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
    beginReview,
    review,
    reconcile,
    cancel: (actor, input) => close(actor, input.missionPk, "cancel"),
    finish: (actor, input) => close(actor, input.missionPk, "finish"),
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
      if (actor.kind !== "worker") throw new MissionActorError("Amendment requires the bound worker actor");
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
      if (unit.state !== "SUBMITTED") throw new FenceConflictError(unit.id, "SUBMITTED", unit.fence);
      return cancelSubmittedWorkUnit(db, { unitId: unit.id, unitFence: unit.fence, reason: input.reason });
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
      if (actor.kind !== "coordinator") throw new MissionActorError("Coordinator command invoked by a worker actor");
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
