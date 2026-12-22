import type { DatabaseAdapter } from "swarm-mail";
import {
  DELIVERED_CELL_PROJECTION_STATES,
  TERMINAL_CELL_PROJECTION_STATES,
  type CloseIntent,
  type Mission,
  type WorkUnit,
} from "../schema.js";
import { projectMissionCellProjection } from "../projection/cells.js";
import { MissionFenceConflictError, MissionNotDrainedError } from "./errors.js";
import { isRecord } from "./shared.js";
import { transitionWorkUnit } from "./transitions.js";
import { startPublishing } from "./unit.js";
import type { MissionCloseFence } from "./types.js";
import { TERMINAL_WORK_UNIT_STATES } from "../schema.js";

export const TERMINAL_WORK_UNIT_STATES_SQL =
  `(${TERMINAL_WORK_UNIT_STATES.map((state) => `'${state}'`).join(", ")})`;

/** Grace window (plan §3.2) applied when a mission closes without an explicit `close_grace_ms`. */
export const DEFAULT_CLOSE_GRACE_MS = 120_000;

const sqlList = (values: readonly string[]): string => `(${values.map((value) => `'${value}'`).join(", ")})`;

export const TERMINAL_CELL_PROJECTION_STATES_SQL = sqlList(TERMINAL_CELL_PROJECTION_STATES);
export const DELIVERED_CELL_PROJECTION_STATES_SQL = sqlList(DELIVERED_CELL_PROJECTION_STATES);

/** Mission states that can no longer change without a new mission. */
export const TERMINAL_MISSION_STATES = ["FINISHED", "CLOSED_INCOMPLETE", "CANCELLED", "ABANDONED"] as const;

/** A mission is delivered when every projected cell is `done` or `waived`. */
const DELIVERED_SQL = `NOT EXISTS (
  SELECT 1 FROM swarmx_cell_projection p
   WHERE p.mission_pk = swarmx_missions.id
     AND p.state NOT IN ${DELIVERED_CELL_PROJECTION_STATES_SQL})`;

export async function getMissionByPk(db: DatabaseAdapter, missionId: string): Promise<Mission | null> {
  const result = await db.query("SELECT * FROM swarmx_missions WHERE id = ?", [missionId]);
  const row: unknown = result.rows[0];
  return isRecord(row) ? (row as unknown as Mission) : null;
}

async function countLiveUnits(db: DatabaseAdapter, missionId: string): Promise<number> {
  const result = await db.query(
    `SELECT COUNT(id) AS n FROM swarmx_work_units WHERE mission_pk = ? AND state NOT IN ${TERMINAL_WORK_UNIT_STATES_SQL}`,
    [missionId],
  );
  const row: unknown = result.rows[0];
  return isRecord(row) ? Number(row.n ?? 0) : 0;
}

async function countNonTerminalProjectedCells(db: DatabaseAdapter, missionId: string): Promise<number> {
  const result = await db.query(
    `SELECT COUNT(cell_id) AS n FROM swarmx_cell_projection
      WHERE mission_pk = ? AND state NOT IN ${TERMINAL_CELL_PROJECTION_STATES_SQL}`,
    [missionId],
  );
  const row: unknown = result.rows[0];
  return isRecord(row) ? Number(row.n ?? 0) : 0;
}

async function listMissionUnits(db: DatabaseAdapter, missionId: string): Promise<WorkUnit[]> {
  const result = await db.query(
    "SELECT * FROM swarmx_work_units WHERE mission_pk = ? ORDER BY created_at, id",
    [missionId],
  );
  return result.rows.flatMap((row) => (isRecord(row) ? [row as unknown as WorkUnit] : []));
}

async function getUnit(db: DatabaseAdapter, unitId: string): Promise<WorkUnit | null> {
  const result = await db.query("SELECT * FROM swarmx_work_units WHERE id = ?", [unitId]);
  const row: unknown = result.rows[0];
  return isRecord(row) ? (row as unknown as WorkUnit) : null;
}

/**
 * `meta_json` payload for a close that carries a reason:
 * `{ cancel: { reason, actor, at } }` for cancel/abandon and
 * `{ finish: { reason, actor, at } }` for a finish reason. Existing keys are
 * preserved; a finish without a reason returns null so no key is created.
 */
async function cancelMetaJson(
  db: DatabaseAdapter,
  input: MissionCloseFence & { intent: CloseIntent },
): Promise<string | null> {
  if (input.intent === "finish" && (input.reason === undefined || input.reason.length === 0)) return null;
  const current = await getMissionByPk(db, input.missionPk);
  let meta: Record<string, unknown> = {};
  if (current?.meta_json != null) {
    try {
      const parsed: unknown = JSON.parse(current.meta_json);
      if (isRecord(parsed)) meta = { ...parsed };
    } catch {
      // swarmx: intentional-swallow malformed stored state
    }
  }
  const entry = { reason: input.reason ?? "", actor: input.actor ?? null, at: Date.now() };
  return JSON.stringify({
    ...meta,
    [input.intent === "finish" ? "finish" : "cancel"]: entry,
  });
}

/** Fenced OPEN -> CLOSING. Replaying with the pre-close fence and same intent returns the CLOSING row. */
export async function beginMissionClose(
  db: DatabaseAdapter,
  input: MissionCloseFence & { intent: CloseIntent },
): Promise<Mission> {
  const metaJson = await cancelMetaJson(db, input);
  const result = await db.query(
    `UPDATE swarmx_missions SET state = 'CLOSING', close_intent = ?, fence = fence + 1, meta_json = COALESCE(?, meta_json), updated_at = ?
     WHERE id = ? AND session_id = ? AND fence = ? AND state = 'OPEN' RETURNING *`,
    [input.intent, metaJson, Date.now(), input.missionPk, input.ownerSessionId, input.expectedFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as Mission;
  const current = await getMissionByPk(db, input.missionPk);
  if (current !== null && current.session_id === input.ownerSessionId && current.state === "CLOSING"
    && current.close_intent === input.intent && Number(current.fence) === input.expectedFence + 1) {
    return current;
  }
  throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
}

/**
 * Fenced CLOSING/finish -> CLOSING/cancel|abandon, incrementing the fence. Replaying with the
 * pre-escalation fence and the same intent returns the escalated row.
 */
export async function escalateMissionCloseIntent(
  db: DatabaseAdapter,
  input: MissionCloseFence & { intent: "cancel" | "abandon" },
): Promise<Mission> {
  const metaJson = await cancelMetaJson(db, input);
  const result = await db.query(
    `UPDATE swarmx_missions SET close_intent = ?, fence = fence + 1, meta_json = COALESCE(?, meta_json), updated_at = ?
     WHERE id = ? AND session_id = ? AND fence = ? AND state = 'CLOSING' AND close_intent = 'finish' RETURNING *`,
    [input.intent, metaJson, Date.now(), input.missionPk, input.ownerSessionId, input.expectedFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as Mission;
  const current = await getMissionByPk(db, input.missionPk);
  if (current !== null && current.session_id === input.ownerSessionId && current.state === "CLOSING"
    && current.close_intent === input.intent && Number(current.fence) === input.expectedFence + 1) {
    return current;
  }
  throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
}

/** Idempotent cancel/abandon cascade; PUBLISHING/RETURNING and APPROVED-with-effects are left to drain. */
export async function cascadeMissionClose(
  db: DatabaseAdapter,
  input: MissionCloseFence & { intent: "cancel" | "abandon" },
): Promise<{ unitIds: string[] }> {
  const nextState = input.intent === "cancel" ? "CANCELLED" : "ABANDONED";
  const result = await db.query(
    `UPDATE swarmx_work_units SET state = ?, fence = fence + 1, reason = COALESCE(reason, ?), updated_at = ?
     WHERE mission_pk = ?
       AND (state IN ('RESERVED', 'BOUND', 'SUBMITTED', 'IN_REVIEW')
         OR (state = 'APPROVED' AND NOT EXISTS (
           SELECT 1 FROM swarmx_effects e WHERE e.unit_id = swarmx_work_units.id)))
       AND EXISTS (
         SELECT 1 FROM swarmx_missions m WHERE m.id = swarmx_work_units.mission_pk
           AND m.session_id = ? AND m.fence = ? AND m.state = 'CLOSING' AND m.close_intent = ?)
     RETURNING id`,
    [nextState, `mission_${input.intent}`, Date.now(), input.missionPk, input.ownerSessionId, input.expectedFence, input.intent],
  );
  const unitIds = result.rows.flatMap((row) => (isRecord(row) && typeof row.id === "string" ? [row.id] : []));
  if (unitIds.length > 0) return { unitIds };
  const mission = await getMissionByPk(db, input.missionPk);
  if (mission === null || mission.session_id !== input.ownerSessionId || mission.state !== "CLOSING"
    || mission.close_intent !== input.intent || Number(mission.fence) !== input.expectedFence) {
    throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
  }
  return { unitIds };
}

export interface MissionDrainInput extends MissionCloseFence {
  /** Clock override for tests and replay; defaults to `Date.now()`. */
  now?: number;
  /** Settles effects of APPROVED/PUBLISHING/RETURNING units; the command layer wires the real drain. */
  drainEffects?: (unitId: string) => Promise<void>;
}

/** What one close attempt did to the mission's units (plan §3.2). */
export interface MissionDrainReport {
  /** RESERVED-never-bound units cancelled with `never_dispatched`. */
  cancelledNeverDispatched: string[];
  /** BOUND units revoked after the grace window, checkpoint first. */
  revoked: string[];
  /** PUBLISHING/RETURNING units failed with `effect_timeout`. */
  effectTimeouts: string[];
  /** SUBMITTED/IN_REVIEW units left for a verdict or waiver (never cancelled). */
  awaitingReview: string[];
  /** BOUND units asked to cancel but still inside the grace window. */
  cancelRequested: string[];
  /** Milliseconds left before the grace window expires (0 once expired). */
  graceRemainingMs: number;
}

/** Checkpoint written before a BOUND unit is revoked, so its work is recoverable (plan §3.2/§3.5). */
async function checkpointUnit(db: DatabaseAdapter, mission: Mission, unit: WorkUnit, now: number): Promise<void> {
  await db.query(
    `INSERT INTO swarmx_checkpoints (checkpoint_id, mission_pk, unit_id, label, state_json, created_at)
     VALUES (?, ?, ?, 'mission_close', ?, ?) ON CONFLICT(checkpoint_id) DO NOTHING`,
    [
      `close:${unit.id}:${unit.fence}`,
      mission.id,
      unit.id,
      JSON.stringify({ state: unit.state, fence: unit.fence, worker_session: unit.worker_session }),
      now,
    ],
  );
}

/**
 * One close drain step with the grace window (plan §3.2).
 *
 * - `RESERVED` never bound -> `CANCELLED(never_dispatched)` immediately.
 * - `BOUND` -> `cancel_requested` inside the window; after it, checkpoint then `REVOKED(mission_closed)`.
 * - `SUBMITTED|IN_REVIEW` -> never silently cancelled; after the window they only get `review_timeout`.
 * - `APPROVED|PUBLISHING|RETURNING` -> effect drain; after the window a stuck publish/return is `FAILED(effect_timeout)`.
 */
export async function drainMissionClose(
  db: DatabaseAdapter,
  input: MissionDrainInput,
): Promise<MissionDrainReport> {
  const mission = await getMissionByPk(db, input.missionPk);
  if (mission === null || mission.session_id !== input.ownerSessionId
    || Number(mission.fence) !== input.expectedFence || mission.state !== "CLOSING") {
    throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
  }
  const now = input.now ?? Date.now();
  const graceMs = mission.close_grace_ms ?? DEFAULT_CLOSE_GRACE_MS;
  const deadline = Number(mission.updated_at) + graceMs;
  const expired = now >= deadline;
  const report: MissionDrainReport = {
    cancelledNeverDispatched: [],
    revoked: [],
    effectTimeouts: [],
    awaitingReview: [],
    cancelRequested: [],
    graceRemainingMs: Math.max(0, deadline - now),
  };
  for (const unit of await listMissionUnits(db, input.missionPk)) {
    switch (unit.state) {
      case "RESERVED": {
        const cancelled = await transitionWorkUnit(db, {
          unitId: unit.id,
          expectedState: "RESERVED",
          unitFence: Number(unit.fence),
          nextState: "CANCELLED",
          patch: { kind: "cancel", reason: "mission_closed: never_dispatched" },
        });
        await db.query("UPDATE swarmx_work_units SET reason_code = 'never_dispatched' WHERE id = ?", [cancelled.id]);
        report.cancelledNeverDispatched.push(cancelled.id);
        break;
      }
      case "BOUND": {
        if (!expired) {
          await db.query(
            `UPDATE swarmx_work_units SET reason_code = 'mission_closed',
               reason = COALESCE(reason, 'cancel_requested: mission closing; checkpoint pending')
             WHERE id = ? AND state = 'BOUND' AND fence = ?`,
            [unit.id, unit.fence],
          );
          report.cancelRequested.push(unit.id);
          break;
        }
        await checkpointUnit(db, mission, unit, now);
        const revoked = await transitionWorkUnit(db, {
          unitId: unit.id,
          expectedState: "BOUND",
          unitFence: Number(unit.fence),
          nextState: "REVOKED",
          patch: { kind: "revoke", reason: "mission_closed" },
        });
        await db.query("UPDATE swarmx_work_units SET reason_code = 'mission_closed' WHERE id = ?", [revoked.id]);
        report.revoked.push(revoked.id);
        break;
      }
      case "SUBMITTED":
      case "IN_REVIEW": {
        if (expired) {
          await db.query("UPDATE swarmx_work_units SET reason_code = 'review_timeout' WHERE id = ?", [unit.id]);
        }
        report.awaitingReview.push(unit.id);
        break;
      }
      case "APPROVED":
      case "PUBLISHING":
      case "RETURNING": {
        if (unit.state === "APPROVED") {
          // APPROVED has no drainable effects yet: promote first so the drain (and the
          // effect_timeout fallback) can act on it, otherwise it blocks the barrier forever.
          const promoted = await startPublishing(db, { unitId: unit.id, unitFence: Number(unit.fence) });
          if (promoted.state !== "PUBLISHING") break;
        }
        if (input.drainEffects !== undefined) {
          try {
            await input.drainEffects(unit.id);
          } catch {
            // swarmx: intentional-swallow the barrier still refuses while the unit is live
          }
        }
        const current = await getUnit(db, unit.id);
        if (expired && (current?.state === "PUBLISHING" || current?.state === "RETURNING")) {
          const failed = await transitionWorkUnit(db, {
            unitId: current.id,
            expectedState: current.state,
            unitFence: Number(current.fence),
            nextState: "FAILED",
            patch: {
              kind: "fail",
              errorJson: JSON.stringify({ code: "effect_timeout" }),
              reason: "effect_timeout",
            },
          });
          await db.query("UPDATE swarmx_work_units SET reason_code = 'effect_timeout' WHERE id = ?", [failed.id]);
          report.effectTimeouts.push(failed.id);
        }
        break;
      }
      default:
        break;
    }
  }
  return report;
}

/**
 * Barrier: CLOSING -> terminal once no live unit and no non-terminal projected cell remain.
 *
 * A finish that still has work is closed as `CLOSED_INCOMPLETE` (`outcome=incomplete`);
 * only a fully delivered projection yields `FINISHED` (`outcome=delivered`).
 */
export async function finishMissionClose(
  db: DatabaseAdapter,
  input: MissionCloseFence & { now?: number; drainEffects?: (unitId: string) => Promise<void> },
): Promise<Mission> {
  const now = input.now ?? Date.now();
  const closing = await getMissionByPk(db, input.missionPk);
  if (closing !== null && closing.session_id === input.ownerSessionId
    && closing.state === "CLOSING" && Number(closing.fence) === input.expectedFence) {
    await drainMissionClose(db, { ...input, now });
    if (await countLiveUnits(db, input.missionPk) > 0) throw new MissionNotDrainedError(input.missionPk);
    await projectMissionCellProjection(db, input.missionPk, { now, closing: true });
  }
  const result = await db.query(
    `UPDATE swarmx_missions
     SET state = CASE
           WHEN close_intent = 'cancel' THEN 'CANCELLED'
           WHEN close_intent = 'abandon' THEN 'ABANDONED'
           WHEN ${DELIVERED_SQL} THEN 'FINISHED'
           ELSE 'CLOSED_INCOMPLETE'
         END,
         outcome = CASE
           WHEN close_intent = 'cancel' THEN 'cancelled'
           WHEN close_intent = 'abandon' THEN 'abandoned'
           WHEN ${DELIVERED_SQL} THEN 'delivered'
           ELSE 'incomplete'
         END,
         fence = fence + 1, updated_at = ?
     WHERE id = ? AND session_id = ? AND fence = ? AND state = 'CLOSING'
       AND NOT EXISTS (SELECT 1 FROM swarmx_work_units u
         WHERE u.mission_pk = swarmx_missions.id AND u.state NOT IN ${TERMINAL_WORK_UNIT_STATES_SQL})
       AND NOT EXISTS (SELECT 1 FROM swarmx_cell_projection p
         WHERE p.mission_pk = swarmx_missions.id AND p.state NOT IN ${TERMINAL_CELL_PROJECTION_STATES_SQL})
     RETURNING *`,
    [now, input.missionPk, input.ownerSessionId, input.expectedFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as Mission;
  const mission = await getMissionByPk(db, input.missionPk);
  if (mission !== null && mission.session_id === input.ownerSessionId) {
    const fence = Number(mission.fence);
    if ((TERMINAL_MISSION_STATES as readonly string[]).includes(mission.state) && fence === input.expectedFence + 1) {
      return mission;
    }
    if (mission.state === "CLOSING" && fence === input.expectedFence) {
      if ((await countLiveUnits(db, input.missionPk)) > 0
        || (await countNonTerminalProjectedCells(db, input.missionPk)) > 0) {
        throw new MissionNotDrainedError(input.missionPk);
      }
    }
  }
  throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
}

/** Owner/fence guarded consolidation write, OPEN missions only. */
export async function setMissionConsolidation(
  db: DatabaseAdapter,
  input: MissionCloseFence & { consolidationJson: string | null },
): Promise<Mission> {
  const result = await db.query(
    `UPDATE swarmx_missions SET consolidation_json = ?, fence = fence + 1, updated_at = ?
     WHERE id = ? AND session_id = ? AND fence = ? AND state = 'OPEN' RETURNING *`,
    [input.consolidationJson, Date.now(), input.missionPk, input.ownerSessionId, input.expectedFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as Mission;
  throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
}
