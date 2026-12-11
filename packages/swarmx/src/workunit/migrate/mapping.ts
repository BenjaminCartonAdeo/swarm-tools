/** Per-record projection helpers for the legacy lifecycle import. */
import type { DispatchAttempt, MissionState } from "../../types.js";

export interface ImportedMission {
  pk: string;
  missionID: string;
  mission: MissionState;
}

export function missionIdOf(mission: MissionState): string {
  return mission.missionID ?? `legacy:${mission.createdAt}`;
}

export function belongsTo(attempt: DispatchAttempt, mission: ImportedMission): boolean {
  if (attempt.sessionID !== mission.mission.sessionID) return false;
  if (attempt.missionID !== undefined) return attempt.missionID === mission.missionID;
  return attempt.ts >= mission.mission.createdAt;
}

export function toMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}
