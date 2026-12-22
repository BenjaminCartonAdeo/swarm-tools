import { createHash } from "node:crypto";
import type { DatabaseAdapter } from "swarm-mail";
import { LEGAL_WORK_UNIT_TRANSITIONS, type WorkUnit, type WorkUnitState } from "../schema.js";
import {
  AssignmentMismatchError,
  BudgetExceededError,
  BudgetGateError,
  BudgetPolicyError,
  CallSettledError,
  CellBusyError,
  IdempotencyConflictError,
  MissionClosedError,
  MissionOwnerMismatchError,
  ReservationConflictError,
  RetryNotAllowedError,
} from "./errors.js";
import { isRecord, valueAsNumber, valueAsString } from "./shared.js";
import type { ReserveWorkUnitInput, RetryWorkUnitInput } from "./types.js";
import { getWorkUnit, workUnitLeaseMs } from "./unit.js";

interface BudgetPolicyV1 {
  total: number;
  perCellIterations: number;
  workerShare: { agent: string; maxFraction: number } | null;
  version: 1;
}

function parseBudgetPolicy(value: unknown): BudgetPolicyV1 {
  if (typeof value !== "string") throw new BudgetPolicyError();
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new BudgetPolicyError();
  }
  if (!isRecord(parsed)) throw new BudgetPolicyError();
  const { total, perCellIterations, workerShare, version } = parsed;
  if (version !== 1 || typeof total !== "number" || !Number.isFinite(total) || total < 0
    || typeof perCellIterations !== "number" || !Number.isSafeInteger(perCellIterations) || perCellIterations < 0) {
    throw new BudgetPolicyError();
  }
  let parsedShare: BudgetPolicyV1["workerShare"] = null;
  if (workerShare !== null) {
    if (!isRecord(workerShare) || typeof workerShare.agent !== "string" || workerShare.agent.length === 0
      || typeof workerShare.maxFraction !== "number" || !Number.isFinite(workerShare.maxFraction)
      || workerShare.maxFraction < 0 || workerShare.maxFraction > 1) {
      throw new BudgetPolicyError();
    }
    parsedShare = { agent: workerShare.agent, maxFraction: workerShare.maxFraction };
  }
  return { total, perCellIterations, workerShare: parsedShare, version: 1 };
}

function sameReservation(unit: WorkUnit, missionPk: string, input: ReserveWorkUnitInput): boolean {
  return unit.mission_pk === missionPk
    && unit.cell_id === input.cellId
    && unit.dispatch_token === input.dispatchToken
    && unit.worker_agent === input.workerAgent
    && unit.budget_charge === input.budgetCharge
    && unit.idem_key === input.idemKey
    && unit.attempt_no === input.attemptNo
    && unit.retry_of === (input.retryOf ?? null);
}

function isTerminal(state: WorkUnitState): boolean {
  return LEGAL_WORK_UNIT_TRANSITIONS[state].length === 0;
}

export async function reserveWorkUnit(db: DatabaseAdapter, input: ReserveWorkUnitInput): Promise<WorkUnit> {
  const now = Date.now();
  const leaseExpiresAt = now + workUnitLeaseMs();
  const inserted = await db.query(
    `INSERT INTO swarmx_work_units
      (id, project, mission_pk, call_id, cell_id, idem_key, attempt_no, retry_of, state, fence, dispatch_token, worker_agent, budget_charge, created_at, updated_at, heartbeat_at, lease_expires_at)
     SELECT 'unit:' || m.project || ':' || m.mission_id || ':' || ?,
        m.project, m.id, ?, ?, ?, ?, ?, 'RESERVED', 1, ?, ?, ?, ?, ?, ?, ?
      FROM swarmx_missions AS m
      WHERE m.project = ? AND m.mission_id = ? AND m.session_id = ? AND m.state = 'OPEN'
        AND NOT EXISTS (
          SELECT 1 FROM swarmx_legacy_assignments AS assignment
          WHERE assignment.project = m.project AND assignment.cell_id = ?
            AND assignment.state = 'assigned' AND assignment.owner IS NOT NULL
            AND assignment.agent IS NOT NULL AND assignment.agent <> ?)
        AND CASE WHEN m.budget_policy_json IS NULL THEN
          (m.budget_limit IS NULL OR
            COALESCE((SELECT SUM(existing.budget_charge) FROM swarmx_work_units AS existing WHERE existing.mission_pk = m.id), 0) + ? <= m.budget_limit)
        ELSE CASE WHEN json_valid(m.budget_policy_json) THEN
          CASE WHEN json_type(m.budget_policy_json) = 'object'
            AND json_type(m.budget_policy_json, '$.version') = 'integer'
            AND json_extract(m.budget_policy_json, '$.version') = 1
            AND json_type(m.budget_policy_json, '$.total') IN ('integer', 'real')
            AND json_extract(m.budget_policy_json, '$.total') >= 0
            AND json_extract(m.budget_policy_json, '$.total') <= 1.7976931348623157e308
            AND json_type(m.budget_policy_json, '$.perCellIterations') = 'integer'
            AND json_extract(m.budget_policy_json, '$.perCellIterations') >= 0
            AND json_extract(m.budget_policy_json, '$.perCellIterations') <= 9007199254740991
            AND (json_type(m.budget_policy_json, '$.workerShare') = 'null' OR (
              json_type(m.budget_policy_json, '$.workerShare') = 'object'
              AND json_type(m.budget_policy_json, '$.workerShare.agent') = 'text'
              AND length(json_extract(m.budget_policy_json, '$.workerShare.agent')) > 0
              AND json_type(m.budget_policy_json, '$.workerShare.maxFraction') IN ('integer', 'real')
              AND json_extract(m.budget_policy_json, '$.workerShare.maxFraction') >= 0
              AND json_extract(m.budget_policy_json, '$.workerShare.maxFraction') <= 1))
          THEN
            COALESCE((SELECT SUM(existing.budget_charge) FROM swarmx_work_units AS existing WHERE existing.mission_pk = m.id), 0) + ? <= json_extract(m.budget_policy_json, '$.total')
            AND (? <= 0 OR (SELECT COUNT(existing.id) FROM swarmx_work_units AS existing
              WHERE existing.mission_pk = m.id AND existing.cell_id = ? AND existing.budget_charge > 0
                AND existing.state <> 'CANCELLED')
              < json_extract(m.budget_policy_json, '$.perCellIterations'))
            AND (json_type(m.budget_policy_json, '$.workerShare') = 'null'
              OR json_extract(m.budget_policy_json, '$.workerShare.agent') <> ?
              OR COALESCE((SELECT SUM(existing.budget_charge) FROM swarmx_work_units AS existing
                WHERE existing.mission_pk = m.id AND existing.worker_agent = json_extract(m.budget_policy_json, '$.workerShare.agent')), 0) + ?
                <= json_extract(m.budget_policy_json, '$.workerShare.maxFraction') *
                  (COALESCE((SELECT SUM(existing.budget_charge) FROM swarmx_work_units AS existing WHERE existing.mission_pk = m.id), 0) + ?))
          ELSE 0 END
        ELSE 0 END END
      ON CONFLICT DO NOTHING
      RETURNING *`,
    [
      input.callId, input.callId, input.cellId, input.idemKey, input.attemptNo, input.retryOf ?? null,
      input.dispatchToken, input.workerAgent, input.budgetCharge, now, now, now, leaseExpiresAt,
      input.project, input.missionId, input.sessionId,
      input.cellId, input.workerAgent, input.budgetCharge, input.budgetCharge, input.budgetCharge,
      input.cellId, input.workerAgent, input.budgetCharge, input.budgetCharge,
    ],
  );
  const insertedRow: unknown = inserted.rows[0];
  if (isRecord(insertedRow)) return insertedRow as unknown as WorkUnit;

  const missionResult = await db.query(
    `SELECT id, session_id, state, budget_limit, budget_policy_json FROM swarmx_missions
     WHERE project = ? AND mission_id = ?
     ORDER BY CASE WHEN session_id = ? THEN 0 ELSE 1 END LIMIT 1`,
    [input.project, input.missionId, input.sessionId],
  );
  const mission: unknown = missionResult.rows[0];
  if (!isRecord(mission)) throw new MissionClosedError(input.missionId);
  if (valueAsString(mission.session_id) !== input.sessionId) throw new MissionOwnerMismatchError(input.missionId);

  const missionPk = valueAsString(mission.id);
  if (missionPk === null) throw new MissionClosedError(input.missionId);
  const existingCallResult = await db.query(
    "SELECT * FROM swarmx_work_units WHERE project = ? AND call_id = ?",
    [input.project, input.callId],
  );
  const existingCall: unknown = existingCallResult.rows[0];
  if (isRecord(existingCall)) {
    const unit = existingCall as unknown as WorkUnit;
    if (!sameReservation(unit, missionPk, input)) throw new ReservationConflictError();
    if (isTerminal(unit.state)) throw new CallSettledError(input.callId);
    return unit;
  }

  const idemResult = await db.query(
    "SELECT call_id FROM swarmx_work_units WHERE project = ? AND idem_key = ?",
    [input.project, input.idemKey],
  );
  if (idemResult.rows.length > 0) throw new IdempotencyConflictError(input.idemKey);

  const cellResult = await db.query(
    `SELECT id, state FROM swarmx_work_units WHERE project = ? AND cell_id = ?
       AND state NOT IN ('DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')`,
    [input.project, input.cellId],
  );
  if (cellResult.rows.length > 0) {
    const live = cellResult.rows[0] as Record<string, unknown>;
    // The CHECK constraint on state only admits WorkUnitState values.
    throw new CellBusyError(input.cellId, {
      unitId: valueAsString(live.id) ?? "",
      state: valueAsString(live.state) as WorkUnitState,
    });
  }

  if (valueAsString(mission.state) !== "OPEN") throw new MissionClosedError(input.missionId);
  const rawPolicy = mission.budget_policy_json;
  const policy = rawPolicy === null || rawPolicy === undefined ? null : parseBudgetPolicy(rawPolicy);
  const assignmentResult = await db.query(
    `SELECT 1 FROM swarmx_legacy_assignments
     WHERE project = ? AND cell_id = ? AND state = 'assigned' AND owner IS NOT NULL
       AND agent IS NOT NULL AND agent <> ? LIMIT 1`,
    [input.project, input.cellId, input.workerAgent],
  );
  if (assignmentResult.rows.length > 0) throw new AssignmentMismatchError();

  // An iteration is a reviewed attempt. A cancelled submission produced no
  // verdict, so counting it would let one withdrawal burn the per-cell budget
  // and leave the cell impossible to retry; the total spawn budget still charges it.
  const budgetStatsResult = await db.query(
    `SELECT COALESCE(SUM(budget_charge), 0) AS total,
       COALESCE(SUM(CASE WHEN worker_agent = ? THEN budget_charge ELSE 0 END), 0) AS agent_total,
       SUM(CASE WHEN cell_id = ? AND budget_charge > 0 AND state <> 'CANCELLED' THEN 1 ELSE 0 END) AS cell_iterations
     FROM swarmx_work_units WHERE mission_pk = ?`,
    [policy?.workerShare?.agent ?? "", input.cellId, missionPk],
  );
  const budgetStats: unknown = budgetStatsResult.rows[0];
  const chargedTotal = isRecord(budgetStats) ? (valueAsNumber(budgetStats.total) ?? 0) : 0;
  const cellIterations = isRecord(budgetStats) ? (valueAsNumber(budgetStats.cell_iterations) ?? 0) : 0;
  if (policy !== null) {
    if (chargedTotal + input.budgetCharge > policy.total) throw new BudgetGateError("total");
    if (input.budgetCharge > 0 && cellIterations >= policy.perCellIterations) throw new BudgetGateError("cell");
    const agentTotal = isRecord(budgetStats) ? (valueAsNumber(budgetStats.agent_total) ?? 0) : 0;
    if (policy.workerShare !== null && input.workerAgent === policy.workerShare.agent
      && agentTotal + input.budgetCharge > policy.workerShare.maxFraction * (chargedTotal + input.budgetCharge)) {
      throw new BudgetGateError("share");
    }
  }
  const budgetLimit = valueAsNumber(mission.budget_limit);
  if (policy === null && budgetLimit !== null && chargedTotal + input.budgetCharge > budgetLimit) {
    throw new BudgetExceededError();
  }
  if (policy !== null) throw new ReservationConflictError("WorkUnit reservation failed an undiagnosed budget gate");
  throw new ReservationConflictError("WorkUnit reservation did not match a diagnosable conflict");
}

const retryableStates = new Set<WorkUnitState>(["CHANGES_REQUESTED", "REJECTED", "ABANDONED", "FAILED", "REVOKED"]);

export async function retryWorkUnit(
  db: DatabaseAdapter,
  input: RetryWorkUnitInput,
): Promise<WorkUnit> {
  const prior = await getWorkUnit(db, input.priorUnitId);
  if (prior === null || !retryableStates.has(prior.state) || prior.cell_id === null) {
    throw new RetryNotAllowedError(input.priorUnitId);
  }
  const missionResult = await db.query(
    "SELECT mission_id FROM swarmx_missions WHERE id = ? AND project = ?",
    [prior.mission_pk, prior.project],
  );
  const mission: unknown = missionResult.rows[0];
  const missionId = isRecord(mission) ? valueAsString(mission.mission_id) : null;
  if (missionId === null) throw new RetryNotAllowedError(input.priorUnitId);
  const attemptNo = prior.attempt_no + 1;
  const idemKey = createHash("sha256")
    .update(`${prior.project}|${missionId}|${prior.cell_id}|${attemptNo}`)
    .digest("hex");
  return reserveWorkUnit(db, {
    project: prior.project,
    missionId,
    sessionId: input.sessionId,
    workerAgent: input.workerAgent,
    callId: input.callId,
    dispatchToken: input.dispatchToken,
    cellId: prior.cell_id,
    budgetCharge: input.budgetCharge,
    idemKey,
    attemptNo,
    retryOf: prior.id,
  });
}

export async function recordLegacyAssignment(
  db: DatabaseAdapter,
  input: { project: string; cellId: string; owner?: string },
): Promise<void> {
  const rawJson = JSON.stringify(input.owner === undefined ? {} : { legacy_ambiguous: true });
  await db.query(
    `INSERT INTO swarmx_legacy_assignments (project, cell_id, owner, raw_json, created_at)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT (project, cell_id) DO NOTHING`,
    [input.project, input.cellId, input.owner ?? null, rawJson, Date.now()],
  );
}
