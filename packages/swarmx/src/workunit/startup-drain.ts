/**
 * Task 10 — startup drain of pending work-unit effects.
 *
 * `recoverStaleEffects` runs inside `setupWorkUnitRuntime`, but effect ports need
 * `runTool`, which only exists once the runtime is assembled. `index.ts` therefore
 * launches this drain in the background: it settles unknown effects of every OPEN
 * mission as that mission's owner and never blocks or throws into setup.
 */
import type { SwarmxRuntime } from "../types.js";
import { logSwallowed } from "../log.js";
import { emitDecision } from "../session-events.js";
import { listMissions } from "./mission.js";
import type { Mission } from "./schema.js";
import { reapExpiredLeases } from "./store/unit.js";
import { releaseOrphanedProjectLocks } from "./locks.js";

const DEFAULT_STALE_MISSION_MS = 24 * 60 * 60 * 1000;

/** Stale-mission threshold in ms (`$SWARMX_STALE_MISSION_MS`; positive int, else 24h). */
export function staleMissionThresholdMs(): number {
  const raw = process.env.SWARMX_STALE_MISSION_MS?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_STALE_MISSION_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_STALE_MISSION_MS;
  return parsed;
}

/** Last known mission activity as epoch ms, from created_at/updated_at. */
function missionLastActivityMs(mission: Mission): number {
  const created = Number(mission.created_at);
  const updated = Number(mission.updated_at);
  const safeCreated = Number.isFinite(created) ? created : 0;
  const safeUpdated = Number.isFinite(updated) ? updated : 0;
  return Math.max(safeCreated, safeUpdated);
}

/**
 * Reconciles every OPEN mission of the current project as its owner session.
 *
 * Failures are logged through `log` (default: {@link logSwallowed}) and swallowed:
 * startup must succeed even when one mission's drain cannot run.
 */
export async function drainOpenMissionEffects(
  runtime: SwarmxRuntime,
  log: typeof logSwallowed = logSwallowed,
): Promise<void> {
  const workUnit = runtime.workUnit;
  const projectID = runtime.projectID;
  if (workUnit === undefined || typeof projectID !== "string" || projectID.length === 0) return;

  let missions: Mission[];
  try {
    // Bind the effect ports (drainWorkUnitEffects reads them through the command layer).
    workUnit.createEffectPorts(runtime);
    missions = await listMissions(workUnit.db, projectID);
  } catch (error) {
    log("startup-drain", error, { project: projectID });
    return;
  }

  // Reaper at boot: an overdue lease is a dead worker, not a live unit (plan §3.2, I-6).
  try {
    await reapExpiredLeases(workUnit.db, { project: projectID });
  } catch (error) {
    log("startup-drain.reap", error, { project: projectID });
  }

  // Gates held by a dead owner session (build/cleanup locks, pending completion
  // units) must not survive the process that owned them.
  try {
    await releaseOrphanedProjectLocks(workUnit.db, { project: projectID });
  } catch (error) {
    log("startup-drain.locks", error, { project: projectID });
  }

  for (const mission of missions) {
    if (mission.state !== "OPEN" && mission.state !== "CLOSING") continue;
    try {
      await workUnit.commands.reconcile(
        { kind: "coordinator", sessionId: mission.session_id },
        { missionPk: mission.id },
      );
    } catch (error) {
      log("startup-drain.reconcile", error, { missionPk: mission.id });
    }
  }

  // Stale OPEN/CLOSING missions stay untouched; only a warning + decision are
  // emitted so the coordinator/operator can decide to finish or abandon them.
  const now = Date.now();
  const thresholdMs = staleMissionThresholdMs();
  for (const mission of missions) {
    if (mission.state !== "OPEN" && mission.state !== "CLOSING") continue;
    const lastActivity = missionLastActivityMs(mission);
    const ageMs = now - lastActivity;
    if (ageMs <= thresholdMs) continue;
    const detail = {
      project: projectID,
      missionPk: mission.id,
      missionId: mission.mission_id,
      sessionId: mission.session_id,
      state: mission.state,
      ageMs,
      thresholdMs,
      lastActivityAt: lastActivity,
    };
    log(
      "startup-drain.stale-mission",
      new Error(
        `mission ${mission.mission_id} has been ${mission.state} for ${ageMs}ms (threshold ${thresholdMs}ms)`,
      ),
      detail,
    );
    emitDecision(runtime.sessionEvents, {
      sessionID: mission.session_id,
      epicID: mission.epic_id ?? "",
      decisionType: "mission_stale_open",
      payload: detail,
    });
  }
}
