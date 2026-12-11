import type { MissionCellSnapshot } from "../../types.js";
import type { WorkUnit, WorkUnitState } from "../schema.js";
import { projectMission, type ProjectionInput } from "./mission.js";

function statusFromUnit(state: WorkUnitState): MissionCellSnapshot["status"] {
  switch (state) {
    case "DONE": return "completed";
    case "FAILED":
    case "REJECTED": return "failed";
    case "CHANGES_REQUESTED":
    case "CANCELLED":
    case "ABANDONED":
    case "REVOKED": return "pending";
    default: return "in_progress";
  }
}

function compareUnitRecency(left: WorkUnit, right: WorkUnit): number {
  return left.updated_at === right.updated_at ? left.id.localeCompare(right.id) : left.updated_at - right.updated_at;
}

export function projectMissionCells(input: ProjectionInput & { cells: MissionCellSnapshot[] }): MissionCellSnapshot[] {
  const { mission, units, assignments, cells } = input;
  const hiveCells = new Map(cells.map((cell) => [cell.id, cell]));
  const assignmentByCell = new Map(assignments
    .filter((assignment) => assignment.project === mission.project
      && assignment.mission_pk === mission.id
      && assignment.state === "assigned"
      && assignment.agent !== null)
    .map((assignment) => [assignment.cell_id, assignment]));
  const unitsByCell = new Map<string, WorkUnit[]>();
  for (const unit of units) {
    if (unit.cell_id === null) continue;
    const bucket = unitsByCell.get(unit.cell_id) ?? [];
    bucket.push(unit);
    unitsByCell.set(unit.cell_id, bucket);
  }
  const counts = projectMission(input).counts.attemptsByCell;
  const ids = new Set([...hiveCells.keys(), ...assignmentByCell.keys(), ...unitsByCell.keys()]);
  const projected = [...ids].map((id): MissionCellSnapshot => {
    const hive = hiveCells.get(id);
    const cellUnits = (unitsByCell.get(id) ?? []).sort(compareUnitRecency);
    const latest = cellUnits.at(-1);
    const assigned = assignmentByCell.get(id);
    return {
      id,
      ...(hive?.title === undefined ? {} : { title: hive.title }),
      ...(hive?.status === undefined && latest === undefined ? {} : { status: hive?.status ?? statusFromUnit(latest?.state ?? "RESERVED") }),
      ...(hive?.agent === undefined && assigned?.agent == null && latest?.worker_agent == null
        ? {}
        : { agent: hive?.agent ?? assigned?.agent ?? latest?.worker_agent ?? undefined }),
      attempts: Math.max(hive?.attempts ?? 0, counts[id] ?? 0, cellUnits.length),
      ...(hive?.dependsOn === undefined ? {} : { dependsOn: hive.dependsOn }),
      ...(hive?.epicID === undefined ? {} : { epicID: hive.epicID }),
    };
  }).sort((left, right) => left.id.localeCompare(right.id));
  return projected;
}

export function selectMissionOrphanCandidates(input: { units: WorkUnit[]; now: number; orphanGraceMs: number }): WorkUnit[] {
  const cutoff = input.now - input.orphanGraceMs;
  return input.units
    .filter((unit) => (unit.state === "RESERVED" || unit.state === "BOUND") && unit.updated_at <= cutoff)
    .sort(compareUnitRecency);
}
