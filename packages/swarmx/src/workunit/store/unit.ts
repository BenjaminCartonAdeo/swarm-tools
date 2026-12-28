import type { DatabaseAdapter } from "swarm-mail";
import {
  LEGAL_WORK_UNIT_TRANSITIONS,
  TERMINAL_WORK_UNIT_STATES,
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
import { isRecord, valueAsNumber, valueAsString } from "./shared.js";
import type { SubmitWorkUnitInput } from "./types.js";
import { transitionWorkUnit, recordReplayedTransition } from "./transitions.js";

/**
 * Default lease TTL of a dispatched WorkUnit (plan §3.2).
 *
 * A live unit always carries a lease (invariant I-6): the reaper expires it to
 * `FAILED(lease_expired)` when the worker stops heartbeating.
 */
export const DEFAULT_WORK_UNIT_LEASE_MS = 15 * 60_000;

/** Lease TTL in ms (`$SWARMX_WORK_UNIT_LEASE_MS`; positive int, else 15 min). */
export function workUnitLeaseMs(): number {
  const raw = process.env.SWARMX_WORK_UNIT_LEASE_MS?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_WORK_UNIT_LEASE_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_WORK_UNIT_LEASE_MS;
  return parsed;
}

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
  const now = Date.now();
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: input.expectedState,
      unitFence: input.unitFence,
      nextState: "BOUND",
      patch: { kind: "bind", workerSession: input.workerSessionId, workerAgent: input.workerAgent },
      guard: { sql: "worker_agent = ?", params: [input.workerAgent] },
      assignments: {
        sql: ["heartbeat_at = ?", "lease_expires_at = ?"],
        values: [now, now + workUnitLeaseMs()],
      },
    });
  } catch (error) {
    const current = await getWorkUnit(db, input.unitId);
    if (
      current !== null &&
      current.state === "BOUND" &&
      current.fence === input.unitFence + 1 &&
      current.worker_session === input.workerSessionId &&
      current.worker_agent === input.workerAgent
    ) {
      await recordReplayedTransition(db, {
        unit: current,
        from: input.expectedState,
        patch: { kind: "bind", workerSession: input.workerSessionId, workerAgent: input.workerAgent },
      });
      return current;
    }
    if (current !== null && current.state === input.expectedState && current.fence === input.unitFence
      && current.worker_agent !== input.workerAgent) {
      throw new AssignmentMismatchError();
    }
    throw error;
  }
}

/**
 * Renews the lease of a live unit (fenced; optional worker-session check).
 *
 * The reaper only keeps a unit alive while its lease is fresh, so a long task
 * must heartbeat; a lost fence throws instead of silently renewing a stale one.
 */
export async function heartbeatWorkUnit(
  db: DatabaseAdapter,
  input: { unitId: string; unitFence: number; workerSessionId?: string; now?: number },
): Promise<WorkUnit> {
  const now = input.now ?? Date.now();
  const sessionClause = input.workerSessionId === undefined ? "" : " AND worker_session = ?";
  const result = await db.query(
    `UPDATE swarmx_work_units
     SET heartbeat_at = ?, lease_expires_at = ?, updated_at = ?
     WHERE id = ? AND fence = ? AND state IN ('RESERVED', 'BOUND')${sessionClause} RETURNING *`,
    [now, now + workUnitLeaseMs(), now, input.unitId, input.unitFence, ...(input.workerSessionId === undefined ? [] : [input.workerSessionId])],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as WorkUnit;
  throw new FenceConflictError(input.unitId, "BOUND", input.unitFence);
}

/**
 * Renews the lease of the unit bound to a live worker session (plan §3.2).
 *
 * Called from worker activity (every tool call of a worker session), so a
 * legitimate worker that runs longer than the lease TTL is never reaped while
 * it is still working. The session is the fence here: only the unit bound to
 * exactly this worker session is renewed, and a terminal unit is left alone.
 * Returns the renewed unit, or `null` when nothing live matched (a dead worker
 * is then still bounded by the reaper).
 */
export async function renewWorkerLease(
  db: DatabaseAdapter,
  input: { workerSessionId: string; now?: number },
): Promise<WorkUnit | null> {
  const result = await db.query(
    `SELECT id, fence FROM swarmx_work_units
      WHERE worker_session = ? AND state IN ('RESERVED', 'BOUND')
      ORDER BY created_at, id LIMIT 1`,
    [input.workerSessionId],
  );
  const row: unknown = result.rows[0];
  if (!isRecord(row)) return null;
  const unitId = valueAsString(row.id);
  const fence = valueAsNumber(row.fence);
  if (unitId === null || fence === null) return null;
  try {
    return await heartbeatWorkUnit(db, {
      unitId,
      unitFence: fence,
      workerSessionId: input.workerSessionId,
      ...(input.now === undefined ? {} : { now: input.now }),
    });
  } catch {
    // The unit moved on between the read and the renewal: the reaper owns it now.
    return null;
  }
}

/**
 * Returns the single live unit bound to a worker session, if any.
 *
 * Used by the idle hook: a worker session that goes idle with a failed outcome
 * must fail its unit immediately instead of waiting for the lease reaper.
 */
export async function findLiveUnitByWorkerSession(
  db: DatabaseAdapter,
  workerSessionId: string,
): Promise<WorkUnit | null> {
  const result = await db.query(
    `SELECT * FROM swarmx_work_units
      WHERE worker_session = ? AND state IN ('RESERVED', 'BOUND')
      ORDER BY created_at, id LIMIT 1`,
    [workerSessionId],
  );
  const row: unknown = result.rows[0];
  return isRecord(row) ? (row as unknown as WorkUnit) : null;
}

/**
 * Fenced live-unit failure (`RESERVED|BOUND -> FAILED`) with dispatch reason code.
 *
 * Clears the lease/heartbeat columns in the same CAS update so the reaper can
 * never emit a late `lease_expired` for a failure already settled as
 * `dispatch_failed`. The transition event is derived from the post-fence id.
 */
export async function failActiveWorkUnit(
  db: DatabaseAdapter,
  input: {
    unitId: string;
    fence: number;
    failureClass: string;
    reason: string;
    errorJson: string;
    environment?: string;
    now?: number;
  },
): Promise<WorkUnit> {
  const current = await getWorkUnit(db, input.unitId);
  if (current === null || current.fence !== input.fence || (current.state !== "RESERVED" && current.state !== "BOUND")) {
    throw new FenceConflictError(input.unitId, current?.state ?? "RESERVED", input.fence, current?.fence);
  }
  const now = input.now ?? Date.now();
  const updated = await db.query(
    `UPDATE swarmx_work_units
        SET state = 'FAILED', fence = fence + 1, updated_at = ?, reason_code = 'dispatch_failed',
            reason = ?, error_json = ?, lease_expires_at = NULL, heartbeat_at = NULL
      WHERE id = ? AND fence = ? AND state = ?
      RETURNING *`,
    [now, input.reason, input.errorJson, input.unitId, input.fence, current.state],
  );
  const row: unknown = updated.rows[0];
  if (!isRecord(row)) {
    throw new FenceConflictError(input.unitId, current.state, input.fence);
  }
  const unit = row as unknown as WorkUnit;
  await db.query(
    `INSERT INTO swarmx_events
       (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
     VALUES (?, ?, ?, ?, 'work_unit_transition', 'dispatch_failed', 'system', ?, ?, ?)
     ON CONFLICT(event_id) DO NOTHING`,
    [
      `wu:${unit.id}:${unit.fence}`,
      unit.mission_pk,
      unit.id,
      unit.cell_id,
      JSON.stringify({
        from: current.state,
        to: "FAILED",
        fence: unit.fence,
        patch: "dispatch_failed",
        failure_class: input.failureClass,
        reason: input.reason,
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        error: input.errorJson,
      }),
      now,
      unit.call_id,
    ],
  );
  return unit;
}

/** One unit expired by {@link reapExpiredLeases}. */
export interface ReapedLease {
  unitId: string;
  cellId: string | null;
  stateBefore: "RESERVED" | "BOUND";
  fence: number;
}

/**
 * Expires overdue leases to `FAILED(lease_expired)` (plan §3.2, invariant I-6).
 *
 * Idempotent by construction: each expiry is a fenced conditional update on a
 * live state, so a second pass finds the unit terminal and returns nothing. The
 * ledger event id is derived from the post-transition fence, so a replay after a
 * partial failure cannot duplicate it.
 */
export async function reapExpiredLeases(
  db: DatabaseAdapter,
  options: { now?: number; missionPk?: string; project?: string } = {},
): Promise<ReapedLease[]> {
  const now = options.now ?? Date.now();
  const filters: string[] = [];
  const filterValues: unknown[] = [];
  if (options.missionPk !== undefined) {
    filters.push("mission_pk = ?");
    filterValues.push(options.missionPk);
  }
  if (options.project !== undefined) {
    filters.push("project = ?");
    filterValues.push(options.project);
  }
  const where = filters.length === 0 ? "" : ` AND ${filters.join(" AND ")}`;
  const candidates = await db.query(
    `SELECT id, mission_pk, cell_id, call_id, state, fence, lease_expires_at FROM swarmx_work_units
      WHERE state IN ('RESERVED', 'BOUND') AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?${where}
      ORDER BY created_at, id`,
    [now, ...filterValues],
  );
  const reaped: ReapedLease[] = [];
  for (const candidate of candidates.rows) {
    if (!isRecord(candidate)) continue;
    const unitId = valueAsString(candidate.id);
    const missionPk = valueAsString(candidate.mission_pk);
    const stateBefore = valueAsString(candidate.state) as "RESERVED" | "BOUND" | null;
    const fence = valueAsNumber(candidate.fence);
    const leaseExpiresAt = valueAsNumber(candidate.lease_expires_at);
    if (unitId === null || missionPk === null || stateBefore === null || fence === null) continue;
    const cellId = valueAsString(candidate.cell_id);
    const callId = valueAsString(candidate.call_id);
    const errorJson = JSON.stringify({ code: "lease_expired", lease_expires_at: leaseExpiresAt });
    const updated = await db.query(
      `UPDATE swarmx_work_units
       SET state = 'FAILED', fence = fence + 1, updated_at = ?, reason_code = 'lease_expired',
           reason = COALESCE(reason, 'lease_expired'), error_json = COALESCE(error_json, ?)
       WHERE id = ? AND state = ? AND fence = ? AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
       RETURNING *`,
      [now, errorJson, unitId, stateBefore, fence, now],
    );
    // Another reaper won the race: its transition stands, this pass reports nothing.
    if (!isRecord(updated.rows[0])) continue;
    await db.query(
      `INSERT INTO swarmx_events
         (event_id, mission_pk, unit_id, cell_id, type, code, actor, payload_json, at, correlation_id)
       VALUES (?, ?, ?, ?, 'work_unit_transition', 'lease_expired', 'system', ?, ?, ?)
       ON CONFLICT(event_id) DO NOTHING`,
      [
        `wu:${unitId}:${fence + 1}`,
        missionPk,
        unitId,
        cellId,
        JSON.stringify({ from: stateBefore, to: "FAILED", fence, patch: "lease_expired", lease_expires_at: leaseExpiresAt }),
        now,
        callId,
      ],
    );
    reaped.push({ unitId, cellId, stateBefore, fence: fence + 1 });
  }
  return reaped;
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

async function submitReplay(db: DatabaseAdapter, unit: WorkUnit | null, input: SubmitWorkUnitInput): Promise<WorkUnit> {
  if (unit === null || !SUBMITTED_OR_LATER.has(unit.state)) {
    throw new FenceConflictError(input.unitId, "BOUND", unit?.fence ?? -1);
  }
  if (!sameSubmission(unit, input)) throw new SubmissionConflictError(input.unitId);
  if (unit.state === "SUBMITTED") {
    await recordReplayedTransition(db, {
      unit,
      from: "BOUND",
      patch: {
        kind: "submit",
        evidenceHash: input.evidenceHash,
        diffHash: input.diffHash,
        evidenceJson: input.evidenceJson,
      },
    });
  }
  return unit;
}

/**
 * Immutable submit: BOUND -> SUBMITTED by the bound worker only. An identical replay
 * in SUBMITTED or later returns the saved unit without a write; different evidence conflicts.
 */
export async function submitWorkUnit(db: DatabaseAdapter, input: SubmitWorkUnitInput): Promise<WorkUnit> {
  const current = await getWorkUnit(db, input.unitId);
  if (current === null) throw new FenceConflictError(input.unitId, "BOUND", -1);
  if (current.state !== "BOUND") return submitReplay(db, current, input);
  if (current.worker_session !== input.workerSessionId) throw new WorkerSessionMismatchError(input.unitId);
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: "BOUND",
      unitFence: current.fence,
      nextState: "SUBMITTED",
      patch: { kind: "submit", evidenceHash: input.evidenceHash, diffHash: input.diffHash, evidenceJson: input.evidenceJson },
      guard: { sql: "worker_session = ?", params: [input.workerSessionId] },
    });
  } catch (error) {
    if (!(error instanceof FenceConflictError)) throw error;
    return submitReplay(db, await getWorkUnit(db, input.unitId), input);
  }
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
      await recordReplayedTransition(db, {
        unit: current,
        from: "SUBMITTED",
        patch: { kind: "begin_review", reviewBy: input.reviewBy, reviewDiffHash: input.reviewDiffHash ?? null },
      });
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
  try {
    return await transitionWorkUnit(db, {
      unitId: input.unitId,
      expectedState: "APPROVED",
      unitFence: input.unitFence,
      nextState: "PUBLISHING",
      patch: { kind: "start_publish" },
    });
  } catch (error) {
    if (!(error instanceof FenceConflictError)) throw error;
    const current = await getWorkUnit(db, input.unitId);
    // A row already DONE is returned as-is: its history cannot be rebuilt from one patch.
    if (current !== null && current.fence > input.unitFence && current.state === "DONE") return current;
    if (
      current !== null &&
      current.fence > input.unitFence &&
      (TERMINAL_WORK_UNIT_STATES as readonly WorkUnitState[]).includes(current.state)
    ) {
      return current;
    }
    if (current !== null && current.fence > input.unitFence && current.state === "PUBLISHING") {
      await recordReplayedTransition(db, { unit: current, from: "APPROVED", patch: { kind: "start_publish" } });
      return current;
    }
    throw new FenceConflictError(input.unitId, "APPROVED", input.unitFence);
  }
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
