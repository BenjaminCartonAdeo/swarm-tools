import type { DatabaseAdapter } from "swarm-mail";
import type { Mission, WorkUnit } from "../schema.js";
import { FenceConflictError, getMissionByPk, getWorkUnit, MissionClosedError } from "../store.js";
import type { MissionActor } from "./types.js";

export class MissionActorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MissionActorError";
  }
}

export function requireCoordinator(actor: MissionActor): void {
  if (actor.kind !== "coordinator") throw new MissionActorError("Coordinator command invoked by a worker actor");
}

export function requireWorker(actor: MissionActor, message: string): void {
  if (actor.kind !== "worker") throw new MissionActorError(message);
}

export interface MissionAccess {
  ownedMission(actor: MissionActor, missionPk: string): Promise<Mission>;
  ownedUnit(actor: MissionActor, unitId: string): Promise<{ unit: WorkUnit; mission: Mission }>;
}

/** Actor-checked ownership lookups shared by every coordinator command. */
export function createMissionAccess(db: DatabaseAdapter): MissionAccess {
  async function ownedMission(actor: MissionActor, missionPk: string): Promise<Mission> {
    requireCoordinator(actor);
    const mission = await getMissionByPk(db, missionPk);
    if (mission === null) throw new MissionClosedError(missionPk);
    if (mission.session_id !== actor.sessionId) throw new MissionActorError(`Session ${actor.sessionId} does not own mission ${missionPk}`);
    return mission;
  }

  async function ownedUnit(actor: MissionActor, unitId: string): Promise<{ unit: WorkUnit; mission: Mission }> {
    requireCoordinator(actor);
    const unit = await getWorkUnit(db, unitId);
    if (unit === null) throw new FenceConflictError(unitId, "RESERVED", -1);
    return { unit, mission: await ownedMission(actor, unit.mission_pk) };
  }

  return { ownedMission, ownedUnit };
}
