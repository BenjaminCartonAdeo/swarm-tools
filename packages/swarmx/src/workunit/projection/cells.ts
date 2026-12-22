import type { DatabaseAdapter } from "swarm-mail";
import type { MissionCellSnapshot } from "../../types.js";
import {
  TERMINAL_CELL_PROJECTION_STATES,
  type CellProjectionState,
  type MissionCellProjection,
  type WorkUnit,
  type WorkUnitState,
} from "../schema.js";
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

/** Coarse projection state of a cell from its latest WorkUnit state. */
export function cellProjectionStateFromUnit(state: WorkUnitState): CellProjectionState {
  switch (state) {
    case "RESERVED":
    case "BOUND": return "in_progress";
    case "SUBMITTED": return "submitted";
    case "IN_REVIEW": return "review";
    case "REVIEW_BLOCKED": return "review";
    case "APPROVED": return "approved";
    case "PUBLISHING": return "publishing";
    case "RETURNING": return "returning";
    case "DONE": return "done";
    case "CHANGES_REQUESTED": return "changes_requested";
    case "REJECTED": return "rejected";
    case "FAILED": return "failed";
    case "CANCELLED": return "cancelled";
    case "ABANDONED": return "abandoned";
    case "REVOKED": return "revoked";
  }
}

function isTerminalProjectionState(state: CellProjectionState): boolean {
  return (TERMINAL_CELL_PROJECTION_STATES as readonly CellProjectionState[]).includes(state);
}

function rowString(row: unknown, key: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value = Reflect.get(row, key);
  return typeof value === "string" ? value : null;
}

function rowUnit(row: unknown): WorkUnit | null {
  return typeof row === "object" && row !== null ? row as unknown as WorkUnit : null;
}

/**
 * Cell ids a mission owns, read from its own database only: frozen specs,
 * assignments and attempts. Hive is never consulted (cross-database barrier).
 */
async function missionCellIds(db: DatabaseAdapter, missionPk: string): Promise<string[]> {
  const ids = new Set<string>();
  const sources = [
    `SELECT cell_id FROM swarmx_cell_specs WHERE mission_pk = ?`,
    `SELECT cell_id FROM swarmx_legacy_assignments WHERE mission_pk = ? AND cell_id IS NOT NULL`,
    `SELECT DISTINCT cell_id FROM swarmx_work_units WHERE mission_pk = ? AND cell_id IS NOT NULL`,
  ];
  for (const sql of sources) {
    const result = await db.query(sql, [missionPk]);
    for (const row of result.rows) {
      const cellId = rowString(row, "cell_id");
      if (cellId !== null) ids.add(cellId);
    }
  }
  return [...ids].sort();
}

/**
 * Projects every cell of a mission into `swarmx_cell_projection`.
 *
 * With `closing: true`, a non-terminal cell is projected as `cancelled`
 * (`mission_closed`): the mission is about to reach a terminal state, so the
 * cell will never progress further. A delivered mission keeps its `done` (or
 * `waived`) cells and the close barrier then decides between `FINISHED` and
 * `CLOSED_INCOMPLETE`.
 */
export async function projectMissionCellProjection(
  db: DatabaseAdapter,
  missionPk: string,
  options: { now?: number; closing?: boolean } = {},
): Promise<MissionCellProjection[]> {
  const now = options.now ?? Date.now();
  const unitsResult = await db.query(
    "SELECT * FROM swarmx_work_units WHERE mission_pk = ? ORDER BY updated_at, id",
    [missionPk],
  );
  const latestByCell = new Map<string, WorkUnit>();
  for (const row of unitsResult.rows) {
    const unit = rowUnit(row);
    if (unit === null || unit.cell_id === null) continue;
    const previous = latestByCell.get(unit.cell_id);
    if (previous === undefined || compareUnitRecency(previous, unit) < 0) latestByCell.set(unit.cell_id, unit);
  }
  // Structural cells (the epic and the consolidation cell) are coordinated by
  // the mission lifecycle itself, not by worker attempts: they never gate the
  // delivered outcome (assertConsolidationComplete already enforces them).
  const structural = new Set<string>();
  const missionResult = await db.query(
    "SELECT epic_id, consolidation_json FROM swarmx_missions WHERE id = ?",
    [missionPk],
  );
  const missionRow: unknown = missionResult.rows[0];
  if (typeof missionRow === "object" && missionRow !== null) {
    const epicId = Reflect.get(missionRow, "epic_id");
    if (typeof epicId === "string") structural.add(epicId);
    const consolidationJson = Reflect.get(missionRow, "consolidation_json");
    if (typeof consolidationJson === "string") {
      try {
        const parsed: unknown = JSON.parse(consolidationJson);
        const consolidationCell = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "cellID") : undefined;
        if (typeof consolidationCell === "string") structural.add(consolidationCell);
      } catch {
        // swarmx: intentional-swallow malformed stored state
      }
    }
  }
  for (const cellId of [...structural]) {
    await db.query("DELETE FROM swarmx_cell_projection WHERE mission_pk = ? AND cell_id = ?", [missionPk, cellId]);
  }
  for (const cellId of (await missionCellIds(db, missionPk)).filter((id) => !structural.has(id))) {
    const latest = latestByCell.get(cellId);
    const derived: CellProjectionState = latest === undefined ? "not_started" : cellProjectionStateFromUnit(latest.state);
    const state = options.closing === true && !isTerminalProjectionState(derived) ? "cancelled" : derived;
    const reasonCode = state === "cancelled" && derived !== "cancelled" ? "mission_closed" : null;
    await db.query(
      `INSERT INTO swarmx_cell_projection (mission_pk, cell_id, state, reason_code, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(mission_pk, cell_id) DO UPDATE SET
         state = excluded.state, reason_code = excluded.reason_code, updated_at = excluded.updated_at`,
      [missionPk, cellId, state, reasonCode, now],
    );
  }
  return listMissionCellProjection(db, missionPk);
}

export async function listMissionCellProjection(
  db: DatabaseAdapter,
  missionPk: string,
): Promise<MissionCellProjection[]> {
  const result = await db.query(
    "SELECT * FROM swarmx_cell_projection WHERE mission_pk = ? ORDER BY cell_id",
    [missionPk],
  );
  return result.rows.flatMap((row) =>
    typeof row === "object" && row !== null ? [row as unknown as MissionCellProjection] : []);
}

export function selectMissionOrphanCandidates(input: { units: WorkUnit[]; now: number; orphanGraceMs: number }): WorkUnit[] {
  const cutoff = input.now - input.orphanGraceMs;
  return input.units
    .filter((unit) => (unit.state === "RESERVED" || unit.state === "BOUND") && unit.updated_at <= cutoff)
    .sort(compareUnitRecency);
}
