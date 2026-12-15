import type { DatabaseAdapter } from "swarm-mail";
import {
  LEGAL_WORK_UNIT_TRANSITIONS,
  type TransitionFence,
  type WorkUnit,
  type WorkUnitState,
} from "../schema.js";
import {
  AssignmentMismatchError,
  FenceConflictError,
  IllegalTransitionError,
  SubmissionConflictError,
  WorkerSessionMismatchError,
} from "./errors.js";
import { isRecord } from "./shared.js";
import type { SubmitWorkUnitInput } from "./types.js";
import { transitionWorkUnit } from "./transitions.js";

export async function getWorkUnit(db: DatabaseAdapter, unitId: string): Promise<WorkUnit | null> {
  const result = await db.query("SELECT * FROM swarmx_work_units WHERE id = ?", [unitId]);
  const row: unknown = result.rows[0];
  return isRecord(row) ? (row as unknown as WorkUnit) : null;
}

export async function getMissionBudgetUsed(db: DatabaseAdapter, missionPk: string): Promise<number> {
  const result = await db.query(
    "SELECT COALESCE(SUM(budget_charge), 0) AS total FROM swarmx_work_units WHERE mission_pk = ?",
    [missionPk],
  );
  const row: unknown = result.rows[0];
  if (!isRecord(row)) return 0;
  const total = row.total;
  return typeof total === "number" ? total : Number(total ?? 0);
}

export async function bindWorkUnit(
  db: DatabaseAdapter,
  input: TransitionFence & { workerSessionId: string; workerAgent: string },
): Promise<WorkUnit> {
  if (!(LEGAL_WORK_UNIT_TRANSITIONS[input.expectedState] as readonly WorkUnitState[]).includes("BOUND")) {
    throw new IllegalTransitionError(input.expectedState, "BOUND");
  }
  const result = await db.query(
    `UPDATE swarmx_work_units
     SET state = 'BOUND', fence = fence + 1, updated_at = ?, worker_session = ?, worker_agent = ?
     WHERE id = ? AND state = ? AND fence = ? AND worker_agent = ? RETURNING *`,
    [Date.now(), input.workerSessionId, input.workerAgent, input.unitId, input.expectedState, input.unitFence, input.workerAgent],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  const current = await getWorkUnit(db, input.unitId);
  if (current !== null && current.state === input.expectedState && current.fence === input.unitFence
    && current.worker_agent !== input.workerAgent) {
    throw new AssignmentMismatchError();
  }
  throw new FenceConflictError(input.unitId, input.expectedState, input.unitFence);
}

const SUBMITTED_OR_LATER = new Set<WorkUnitState>([
  "SUBMITTED", "IN_REVIEW", "APPROVED", "PUBLISHING", "RETURNING", "DONE", "CHANGES_REQUESTED", "REJECTED",
]);

/** Fenced RESERVED -> FAILED when the subagent dispatch definitely failed. */
export async function failDispatch(
  db: DatabaseAdapter,
  input: { unitId: string; unitFence: number; errorJson: string },
): Promise<WorkUnit> {
  return transitionWorkUnit(db, {
    unitId: input.unitId, expectedState: "RESERVED", unitFence: input.unitFence,
    nextState: "FAILED", patch: { kind: "dispatch_failed", errorJson: input.errorJson },
  });
}

function sameSubmission(unit: WorkUnit, input: SubmitWorkUnitInput): boolean {
  return unit.evidence_hash === input.evidenceHash && unit.diff_hash === input.diffHash
    && unit.evidence_json === input.evidenceJson;
}

function submitReplay(unit: WorkUnit | null, input: SubmitWorkUnitInput): WorkUnit {
  if (unit === null || !SUBMITTED_OR_LATER.has(unit.state)) {
    throw new FenceConflictError(input.unitId, "BOUND", unit?.fence ?? -1);
  }
  if (!sameSubmission(unit, input)) throw new SubmissionConflictError(input.unitId);
  return unit;
}

/**
 * Immutable submit: BOUND -> SUBMITTED by the bound worker only. An identical replay
 * in SUBMITTED or later returns the saved unit without a write; different evidence conflicts.
 */
export async function submitWorkUnit(db: DatabaseAdapter, input: SubmitWorkUnitInput): Promise<WorkUnit> {
  const current = await getWorkUnit(db, input.unitId);
  if (current === null) throw new FenceConflictError(input.unitId, "BOUND", -1);
  if (current.state !== "BOUND") return submitReplay(current, input);
  if (current.worker_session !== input.workerSessionId) throw new WorkerSessionMismatchError(input.unitId);
  const result = await db.query(
    `UPDATE swarmx_work_units
     SET state = 'SUBMITTED', fence = fence + 1, updated_at = ?, evidence_hash = ?, diff_hash = ?, evidence_json = ?
     WHERE id = ? AND state = 'BOUND' AND fence = ? AND worker_session = ? RETURNING *`,
    [Date.now(), input.evidenceHash, input.diffHash, input.evidenceJson, input.unitId, current.fence, input.workerSessionId],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  return submitReplay(await getWorkUnit(db, input.unitId), input);
}

/** Fenced SUBMITTED -> IN_REVIEW. Replay by the same reviewer returns the IN_REVIEW row. */
export async function beginReviewWorkUnit(
  db: DatabaseAdapter,
  input: { unitId: string; unitFence: number; reviewBy: string; reviewDiffHash?: string | null },
): Promise<WorkUnit> {
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId, expectedState: "SUBMITTED", unitFence: input.unitFence,
      nextState: "IN_REVIEW", patch: { kind: "begin_review", reviewBy: input.reviewBy, reviewDiffHash: input.reviewDiffHash ?? null },
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (current !== null && current.state === "IN_REVIEW" && current.fence === input.unitFence + 1
      && current.review_by === input.reviewBy && (current.review_diff_hash ?? null) === (input.reviewDiffHash ?? null)) {
      return current;
    }
    throw error;
  }
}

/** Fenced APPROVED -> PUBLISHING; replay returns the later row. */
export async function startPublishing(
  db: DatabaseAdapter,
  input: { unitId: string; unitFence: number },
): Promise<WorkUnit> {
  const result = await db.query(
    `UPDATE swarmx_work_units SET state = 'PUBLISHING', fence = fence + 1, updated_at = ?
     WHERE id = ? AND state = 'APPROVED' AND fence = ? RETURNING *`,
    [Date.now(), input.unitId, input.unitFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  const current = await getWorkUnit(db, input.unitId);
  if (current !== null && current.fence > input.unitFence && (current.state === "PUBLISHING" || current.state === "DONE")) {
    return current;
  }
  throw new FenceConflictError(input.unitId, "APPROVED", input.unitFence);
}

/**
 * Fenced SUBMITTED, RESERVED or BOUND -> CANCELLED with a reason.
 *
 * `RESERVED` and `BOUND` cover a worker session that died or never submitted
 * (crash, timeout, lost turn): the coordinator must be able to release the cell,
 * otherwise it stays busy forever and the only escape is a new mission. A
 * same-reason replay returns the cancelled row.
 */
export async function cancelSubmittedWorkUnit(
  db: DatabaseAdapter,
  input: {
    unitId: string;
    unitFence: number;
    reason: string;
    expectedState?: "SUBMITTED" | "RESERVED" | "BOUND" | "IN_REVIEW";
  },
): Promise<WorkUnit> {
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId, expectedState: input.expectedState ?? "SUBMITTED", unitFence: input.unitFence,
      nextState: "CANCELLED", patch: { kind: "cancel", reason: input.reason },
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (current?.state === "CANCELLED" && current.reason === input.reason && current.fence === input.unitFence + 1) {
      return current;
    }
    throw error;
  }
}
