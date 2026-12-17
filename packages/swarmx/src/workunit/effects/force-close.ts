import type { DatabaseAdapter } from "swarm-mail";
import type { Mission } from "../schema.js";
import {
  finishMissionClose,
  TERMINAL_WORK_UNIT_STATES_SQL,
  MissionFenceConflictError,
  type MissionCloseFence,
} from "../store.js";
import { ForcedCloseNotAllowedError } from "./errors.js";
import { getMission } from "./shared.js";

/** Guard shared by every forced-close statement: mission fenced/owned/CLOSING and every live unit is evidenced. */
const FORCE_GUARD_SQL = `EXISTS (SELECT 1 FROM swarmx_missions m WHERE m.id = ? AND m.session_id = ? AND m.fence = ? AND m.state = 'CLOSING')
  AND NOT EXISTS (SELECT 1 FROM swarmx_work_units lu WHERE lu.mission_pk = ? AND lu.state NOT IN ${TERMINAL_WORK_UNIT_STATES_SQL}
    AND NOT (lu.state IN ('PUBLISHING', 'RETURNING') AND EXISTS (
      SELECT 1 FROM swarmx_effects fe WHERE fe.unit_id = lu.id AND fe.state IN ('failed_mandatory', 'unknown'))))`;

/**
 * Coordinator forced close: (1) orphan unfinished effects and clear claim tokens, (2) fail evidenced units,
 * (3) run the barrier. Each statement is fenced and idempotent, so a crash between steps is recoverable by retrying.
 *
 * Limitation (intentional): an APPROVED unit that already has effect rows but never reached PUBLISHING is neither
 * cancelled by the cascade nor force-closable here; it must advance to PUBLISHING (and fail mandatorily) or settle.
 */
export async function forceMissionClose(db: DatabaseAdapter, input: MissionCloseFence): Promise<Mission> {
  const guard = [input.missionPk, input.ownerSessionId, input.expectedFence, input.missionPk];
  const mission = await getMission(db, input.missionPk);
  if (mission === null || mission.session_id !== input.ownerSessionId) {
    throw new MissionFenceConflictError(input.missionPk, input.expectedFence);
  }
  if (mission.state === "CLOSING" && Number(mission.fence) === input.expectedFence) {
    const evidence = await db.query(`SELECT 1 AS ok WHERE ${FORCE_GUARD_SQL}`, guard);
    if (evidence.rows.length === 0) throw new ForcedCloseNotAllowedError(input.missionPk);
    const now = Date.now();
    await db.query(
      `UPDATE swarmx_effects
       SET state = 'orphaned', claim_token = NULL, host_instance_id = NULL, claimed_hostname = NULL,
           claimed_by_pid = NULL, claimed_at = NULL, updated_at = ?
       WHERE state IN ('pending', 'in_flight', 'unknown')
         AND unit_id IN (SELECT id FROM swarmx_work_units WHERE mission_pk = ? AND state IN ('PUBLISHING', 'RETURNING'))
         AND ${FORCE_GUARD_SQL}`,
      [now, input.missionPk, ...guard],
    );
    await db.query(
      `UPDATE swarmx_work_units
       SET state = 'FAILED', fence = fence + 1, reason = COALESCE(reason, 'mission_forced_close'),
           error_json = COALESCE(error_json, '{"cause":"failed_mandatory_effect"}'), updated_at = ?
       WHERE mission_pk = ? AND state IN ('PUBLISHING', 'RETURNING') AND ${FORCE_GUARD_SQL}`,
      [now, input.missionPk, ...guard],
    );
  }
  return finishMissionClose(db, input);
}
