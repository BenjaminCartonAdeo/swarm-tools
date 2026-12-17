import type { ConsolidationState, MissionState as ProjectedMissionState } from "../../types.js";
import type { AssignmentRow } from "../mission.js";
import type { Mission, WorkUnit } from "../schema.js";
import { parsePolicy } from "./budget-policy.js";
import { isoTimestamp, mergedRetryCauses } from "./retry-causes.js";
import { isRecord } from "../commands/json.js";

export interface ProjectionInput {
  mission: Mission;
  units: WorkUnit[];
  assignments: AssignmentRow[];
}

function isConsolidationStatus(value: unknown): value is ConsolidationState["status"] {
  return value === "pending" || value === "ready" || value === "dispatched" || value === "completed";
}

function parseConsolidation(mission: Mission): ConsolidationState | undefined {
  if (mission.consolidation_json === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(mission.consolidation_json);
    if (!isRecord(parsed)) return undefined;
    const status = parsed.status;
    if (typeof parsed.epicID !== "string" || parsed.epicID.length === 0
      || typeof parsed.cellID !== "string" || parsed.cellID.length === 0
      || !isConsolidationStatus(status) || typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)
      || (parsed.prompt !== undefined && typeof parsed.prompt !== "string")) {
      return undefined;
    }
    return {
      epicID: parsed.epicID,
      cellID: parsed.cellID,
      status,
      createdAt: parsed.createdAt,
      ...(parsed.prompt === undefined ? {} : { prompt: parsed.prompt }),
    };
  } catch {
    return undefined;
  }
}

function isCharged(unit: WorkUnit): boolean {
  return unit.budget_charge !== null && unit.budget_charge > 0 && unit.cell_id !== null;
}

export function projectMission(input: ProjectionInput): ProjectedMissionState {
  const { mission, units } = input;
  const budgetPolicy = parsePolicy(mission);
  const consolidation = parseConsolidation(mission);
  const attemptsByCell: Record<string, number> = {};
  const chargedCells = new Set<string>();
  for (const unit of units) {
    if (!isCharged(unit) || unit.cell_id === null) continue;
    chargedCells.add(unit.cell_id);
    attemptsByCell[unit.cell_id] = (attemptsByCell[unit.cell_id] ?? 0) + 1;
  }
  const createdAt = isoTimestamp(mission.created_at);
  const updatedAt = isoTimestamp(mission.updated_at);
  return {
    missionID: mission.mission_id,
    projectID: mission.project,
    sessionID: mission.session_id,
    active: mission.state === "OPEN" || mission.state === "CLOSING",
    mode: mission.mode ?? "dev",
    budget: {
      maxSpawns: budgetPolicy.total,
      maxIterations: budgetPolicy.perCellIterations,
      ...(budgetPolicy.workerShare === null ? {} : { workerShare: budgetPolicy.workerShare.maxFraction }),
    },
    counts: {
      spawns: units.length,
      cells: chargedCells.size,
      attemptsByCell,
      workerSpawns: units.filter((unit) => unit.worker_agent === "swarm-worker").length,
    },
    retryCauses: mergedRetryCauses(mission, units),
    ...(consolidation === undefined ? {} : { consolidation }),
    createdAt,
    updatedAt,
  };
}
