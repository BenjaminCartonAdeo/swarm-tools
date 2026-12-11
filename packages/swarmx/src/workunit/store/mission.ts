import type { DatabaseAdapter } from "swarm-mail";
import type { CloseIntent, Mission } from "../schema.js";
import { MissionFenceConflictError, MissionNotDrainedError } from "./errors.js";
import { isRecord } from "./shared.js";
import type { MissionCloseFence } from "./types.js";

export const TERMINAL_WORK_UNIT_STATES_SQL =
  "('DONE', 'CHANGES_REQUESTED', 'REJECTED', 'CANCELLED', 'ABANDONED', 'REVOKED', 'FAILED')";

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

/** Parses a stored `meta_json` object, tolerating null and malformed payloads. */
function parseMissionMeta(json: string | null | undefined): Record<string, unknown> {
  if (json == null) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? { ...parsed } : {};
  } catch {
    // swarmx: intentional-swallow malformed stored state
    return {};
  }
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
  const entry = { reason: input.reason ?? "", actor: input.actor ?? null, at: Date.now() };
  return JSON.stringify({
    ...parseMissionMeta(current?.meta_json),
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

/** Barrier: CLOSING -> terminal only when no live unit remains, in one conditional statement. */
export async function finishMissionClose(db: DatabaseAdapter, input: MissionCloseFence): Promise<Mission> {
  const result = await db.query(
    `UPDATE swarmx_missions
     SET state = CASE close_intent WHEN 'cancel' THEN 'CANCELLED' WHEN 'abandon' THEN 'ABANDONED' ELSE 'FINISHED' END,
         fence = fence + 1, updated_at = ?
     WHERE id = ? AND session_id = ? AND fence = ? AND state = 'CLOSING'
       AND NOT EXISTS (SELECT 1 FROM swarmx_work_units u
         WHERE u.mission_pk = swarmx_missions.id AND u.state NOT IN ${TERMINAL_WORK_UNIT_STATES_SQL})
     RETURNING *`,
    [Date.now(), input.missionPk, input.ownerSessionId, input.expectedFence],
  );
  const row: unknown = result.rows[0];
  if (isRecord(row)) return row as unknown as Mission;
  const mission = await getMissionByPk(db, input.missionPk);
  if (mission !== null && mission.session_id === input.ownerSessionId) {
    const fence = Number(mission.fence);
    if (["FINISHED", "CANCELLED", "ABANDONED"].includes(mission.state) && fence === input.expectedFence + 1) {
      return mission;
    }
    if (mission.state === "CLOSING" && fence === input.expectedFence && (await countLiveUnits(db, input.missionPk)) > 0) {
      throw new MissionNotDrainedError(input.missionPk);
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
