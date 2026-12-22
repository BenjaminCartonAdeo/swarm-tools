import type { MissionMode, RetryCauseRecord } from "../../types.js";
import type { EffectHostIdentity, WorkUnitEffectPorts } from "../effects.js";
import type { AssignmentRow, MissionBudgetPolicy } from "../mission.js";
import type { NextAction } from "../next-actions.js";
import type { Mission, WorkUnit, WorkUnitEffect } from "../schema.js";
import type { ReviewVerdict } from "../store/types.js";
import type { ReserveWorkUnitInput } from "../store.js";

export type MissionActor = { kind: "worker"; sessionId: string } | { kind: "coordinator"; sessionId: string };

export type ReviewStatus = "approved" | "unverifiable" | "needs_changes" | "rejected";

export interface ReviewInput {
  unitId: string;
  status: ReviewStatus;
  /** Explicit verdict; when present it overrides the compatibility `status`. */
  verdict?: ReviewVerdict;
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

/** `report` computes drift and changes nothing; `repair` rewrites the projection. */
export type ReconcileMode = "report" | "repair";

/** One lease the reaper expired during reconcile. */
export interface ReconcileLeaseReport {
  unitId: string;
  cellId: string | null;
  stateBefore: "RESERVED" | "BOUND";
  fence: number;
}

/** CLOSING replay: did the close drain advance the mission or stay blocked? */
export interface ReconcileMissionReport {
  missionId: string;
  stateBefore: Mission["state"];
  stateAfter: Mission["state"];
  replayed: boolean;
  blocked: boolean;
  reason?: string;
}

/** One divergence between `swarmx_cell_projection` and a fresh projection of the units. */
export interface ReconcileProjectionDrift {
  cellId: string;
  kind: "missing" | "orphan" | "state_mismatch" | "reason_mismatch";
  stored: { state: string; reasonCode: string | null } | null;
  expected: { state: string; reasonCode: string | null } | null;
}

export interface ReconcileProjectionReport {
  mode: ReconcileMode;
  drift: ReconcileProjectionDrift[];
  repaired: boolean;
}

/** Full mission-level reconcile report returned by `reconcileMission`. */
export interface ReconcileReport {
  units: ReconcileUnitReport[];
  leases: ReconcileLeaseReport[];
  mission: ReconcileMissionReport;
  projection: ReconcileProjectionReport;
}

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

export type DispatchOutcome =
  | { ok: true; workerSessionId: string; workerAgent: string }
  | { ok: false; error: unknown };

export interface MissionCommands {
  abandon: MissionCommands["cancel"];
  reserve(actor: MissionActor, input: Omit<ReserveWorkUnitInput, "sessionId">): Promise<WorkUnit>;
  settleDispatch(actor: MissionActor, input: { unitId: string; unitFence: number; outcome: DispatchOutcome }): Promise<WorkUnit>;
  bindWorker(actor: MissionActor, input: { unitId: string; unitFence: number; workerSessionId: string; workerAgent: string }): Promise<WorkUnit>;
  submit(actor: MissionActor, input: { unitId: string; evidence: unknown; diff?: string }): Promise<WorkUnit>;
  /** Coordinator-only: records a broker worker's returned result as completion evidence. */
  brokerSubmit(actor: MissionActor, input: { unitId: string; evidence: unknown }): Promise<WorkUnit>;
  beginReview(actor: MissionActor, input: { unitId: string; reviewDiffHash?: string }): Promise<WorkUnit>;
  review(actor: MissionActor, input: ReviewInput): Promise<ReviewResult>;
  reconcile(actor: MissionActor, input: { missionPk: string; cellId?: string; maxAttempts?: number }): Promise<ReconcileUnitReport[]>;
  /** Reaps leases, replays a blocked CLOSING mission and reports/repairs projection drift. */
  reconcileMission(
    actor: MissionActor,
    input: { missionPk: string; cellId?: string; maxAttempts?: number; mode?: ReconcileMode },
  ): Promise<ReconcileReport>;
  cancel(actor: MissionActor, input: { missionPk: string; reason?: string }): Promise<Mission>;
  finish(actor: MissionActor, input: { missionPk: string; reason?: string }): Promise<Mission>;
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
