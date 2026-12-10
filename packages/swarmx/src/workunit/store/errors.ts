import type { WorkUnitState } from "../schema.js";
import type { PatchKind } from "./types.js";

export class IllegalTransitionError extends Error {
  constructor(from: WorkUnitState, to: WorkUnitState) {
    super(`Illegal WorkUnit transition: ${from} -> ${to}`);
    this.name = "IllegalTransitionError";
  }
}

export class FenceConflictError extends Error {
  /** Fence observed on the row at refusal time, when known. */
  readonly currentFence: number | undefined;
  constructor(unitId: string, expectedState: WorkUnitState, unitFence: number, currentFence?: number) {
    super(
      `WorkUnit fence conflict for ${unitId} at ${expectedState}/${unitFence}`
        + (currentFence === undefined ? "" : ` (current fence ${currentFence})`),
    );
    this.name = "FenceConflictError";
    this.currentFence = currentFence;
  }
}

export class InvalidPatchError extends Error {
  readonly expectedKind: PatchKind;
  readonly actualKind: PatchKind | undefined;
  constructor(from: WorkUnitState, to: WorkUnitState, expectedKind: PatchKind, actualKind: PatchKind | undefined) {
    super(`Transition ${from} -> ${to} requires patch kind ${expectedKind}, got ${String(actualKind)}`);
    this.name = "InvalidPatchError";
    this.expectedKind = expectedKind;
    this.actualKind = actualKind;
  }
}

export class ReservationConflictError extends Error {
  constructor(message = "WorkUnit reservation conflicts with an existing call") {
    super(message);
    this.name = "ReservationConflictError";
  }
}

export class CallSettledError extends Error {
  constructor(callId: string) {
    super(`WorkUnit call ${callId} is already settled`);
    this.name = "CallSettledError";
  }
}

export class IdempotencyConflictError extends Error {
  constructor(idemKey: string) {
    super(`WorkUnit idempotency key ${idemKey} is already assigned`);
    this.name = "IdempotencyConflictError";
  }
}

export class CellBusyError extends Error {
  readonly cellId: string;
  /** The competing unit's id and state, when the caller looked them up. */
  readonly unitId: string | null;
  readonly state: WorkUnitState | null;
  constructor(cellId: string, live?: { unitId: string; state: WorkUnitState }) {
    super(`Cell ${cellId} already has a live WorkUnit`);
    this.name = "CellBusyError";
    this.cellId = cellId;
    this.unitId = live?.unitId ?? null;
    this.state = live?.state ?? null;
  }
}

export class BudgetGateError extends Error {
  readonly gate: "total" | "cell" | "share";
  constructor(gate: "total" | "cell" | "share") {
    super(`WorkUnit reservation exceeds the mission ${gate} budget gate`);
    this.name = "BudgetGateError";
    this.gate = gate;
  }
}

export class BudgetExceededError extends BudgetGateError {
  constructor() {
    super("total");
    this.name = "BudgetExceededError";
  }
}

export class AssignmentMismatchError extends Error {
  constructor() {
    super("WorkUnit reservation or binding does not match the assigned agent");
    this.name = "AssignmentMismatchError";
  }
}

export class BudgetPolicyError extends Error {
  constructor() {
    super("Mission budget policy is malformed or unsupported");
    this.name = "BudgetPolicyError";
  }
}

export class MissionClosedError extends Error {
  constructor(missionId: string) {
    super(`Mission ${missionId} is missing or is not OPEN`);
    this.name = "MissionClosedError";
  }
}

export class MissionOwnerMismatchError extends Error {
  constructor(missionId: string) {
    super(`Mission ${missionId} is owned by a different session`);
    this.name = "MissionOwnerMismatchError";
  }
}

export class RetryNotAllowedError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} is not in a retryable terminal state`);
    this.name = "RetryNotAllowedError";
  }
}

export class MissionFenceConflictError extends Error {
  constructor(missionId: string, expectedFence: number) {
    super(`Mission ${missionId} fence/owner/state conflict at fence ${expectedFence}`);
    this.name = "MissionFenceConflictError";
  }
}

export class MissionNotDrainedError extends Error {
  constructor(missionId: string) {
    super(`Mission ${missionId} still has live WorkUnits`);
    this.name = "MissionNotDrainedError";
  }
}

export class SubmissionConflictError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} already holds different submitted evidence`);
    this.name = "SubmissionConflictError";
  }
}

export class WorkerSessionMismatchError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} is bound to a different worker session`);
    this.name = "WorkerSessionMismatchError";
  }
}

export class ReviewIntentConflictError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} already holds a different review intent`);
    this.name = "ReviewIntentConflictError";
  }
}

export class EffectReplayConflictError extends Error {
  constructor(effectId: string) {
    super(`WorkUnit effect ${effectId} exists with a different operation or request`);
    this.name = "EffectReplayConflictError";
  }
}

export class EffectsNotSettledError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} mandatory effect has not succeeded`);
    this.name = "EffectsNotSettledError";
  }
}

export class AmendmentConflictError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} completion amendment conflicts with its state, fence, worker or saved amendment`);
    this.name = "AmendmentConflictError";
  }
}

export class WorkUnitNotFoundError extends Error {
  constructor(unitId: string) {
    super(`WorkUnit ${unitId} was not found`);
    this.name = "WorkUnitNotFoundError";
  }
}

export class InvalidRevokeReasonError extends Error {
  constructor() {
    super("Revoke requires a nonblank reason");
    this.name = "InvalidRevokeReasonError";
  }
}

export class LiveMissionError extends Error {
  constructor(project: string) {
    super(`Project ${project} has a live (OPEN or CLOSING) mission`);
    this.name = "LiveMissionError";
  }
}
