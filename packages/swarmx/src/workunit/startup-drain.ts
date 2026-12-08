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
import { listMissions } from "./mission.js";
import type { Mission } from "./schema.js";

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

  for (const mission of missions) {
    if (mission.state !== "OPEN") continue;
    try {
      await workUnit.commands.reconcile(
        { kind: "coordinator", sessionId: mission.session_id },
        { missionPk: mission.id },
      );
    } catch (error) {
      log("startup-drain.reconcile", error, { missionPk: mission.id });
    }
  }
}
