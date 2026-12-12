/**
 * Native `swarm_status` (Task 12): the legacy epic status shape, computed from
 * the mission ledger and Hive together.
 *
 * The ledger wins over Hive exactly as `derivedCellStatus` does, and the files
 * a cell reports come from its unit evidence (`effectiveCompletionFiles`) —
 * never an empty placeholder when evidence exists. `project_key` is accepted
 * for compatibility and ignored: the runtime project path is authoritative.
 */
import { hiveFor } from "../hive-access.js";
import { asProjectPath } from "../project-path.js";
import { LocalToolError, type SwarmxRuntime, type ToolExecuteResult, type ToolSpec } from "../types.js";
import { derivedCellStatus, type DerivedStatus } from "../workunit/derived-status.js";
import { listEffects } from "../workunit/effects.js";
import { listMissions, listUnits } from "../workunit/mission.js";
import { readReviewFeedback } from "../workunit/review-feedback.js";
import type { WorkUnit, WorkUnitEffect } from "../workunit/schema.js";
import { effectiveCompletionFiles } from "../workunit/store.js";

/** Legacy agent status values the V1 `swarm_status` emitted. */
type LegacyAgentStatus = "pending" | "running" | "completed" | "failed";

/** One entry of the legacy `agents[]` array, enriched with the derived status. */
interface LegacyAgent {
  bead_id: string;
  agent_name: string;
  status: LegacyAgentStatus;
  files: string[];
  derived_status: DerivedStatus;
  /** Reviewer feedback, normalised; `null` when the cell has no review. */
  review_feedback: ReturnType<typeof readReviewFeedback>;
}

/** One ledger unit exposed on the native result. */
interface UnitRow {
  unit_id: string;
  cell_id: string | null;
  attempt: number;
  state: WorkUnit["state"];
  worker_agent: string | null;
  files_touched: string[];
  effects: Array<Pick<WorkUnitEffect, "kind" | "state" | "attempt">>;
}

const LEGACY_STATUS: Record<DerivedStatus, LegacyAgentStatus> = {
  not_started: "pending",
  running: "running",
  in_review: "running",
  finalizing: "running",
  needs_changes: "running",
  done: "completed",
  failed: "failed",
  blocked_by: "pending",
};

/** Native `swarm_status` spec: local routing, legacy input, project_key ignored. */
export const SWARM_STATUS_SPEC: ToolSpec = {
  name: "swarm_status",
  description:
    "Get status of a swarm by epic ID. Reads the mission ledger and Hive together; each cell reports a derived status and the files from its unit evidence. project_key is accepted and ignored — the runtime project path is authoritative.",
  inputSchema: {
    type: "object",
    properties: {
      epic_id: { type: "string", description: "Epic bead ID" },
      project_key: { type: "string", description: "Ignored; the runtime project path is authoritative" },
    },
    required: ["epic_id"],
    additionalProperties: false,
  },
  kind: "local",
  status: "active",
};

function requireEpicID(input: Record<string, unknown>): string {
  const value = input.epic_id;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new LocalToolError("swarm_status", "invalid_input", "epic_id must be a non-empty string");
  }
  return value.trim();
}

async function effectsOf(db: Parameters<typeof listEffects>[0], unitId: string): Promise<UnitRow["effects"]> {
  return (await listEffects(db, unitId)).map((effect) => ({
    kind: effect.kind,
    state: effect.state,
    attempt: effect.attempt,
  }));
}

async function latestUnitsByCell(db: Parameters<typeof listUnits>[0], projectID: string): Promise<{
  all: WorkUnit[];
  byCell: Map<string, WorkUnit>;
}> {
  const missions = await listMissions(db, projectID);
  const all: WorkUnit[] = [];
  for (const mission of missions) {
    all.push(...(await listUnits(db, mission.id)));
  }
  const byCell = new Map<string, WorkUnit>();
  for (const unit of all) {
    if (unit.cell_id === null) continue;
    const current = byCell.get(unit.cell_id);
    if (current === undefined || unit.attempt_no > current.attempt_no) byCell.set(unit.cell_id, unit);
  }
  return { all, byCell };
}

/**
 * Builds the legacy `swarm_status` payload, adding `units[]` and per-cell
 * `derived_status`.
 */
export async function runSwarmStatus(
  runtime: SwarmxRuntime,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const tool = "swarm_status";
  const epicID = requireEpicID(input);
  const workUnit = runtime.workUnit;
  const projectID =
    typeof runtime.projectID === "string" && runtime.projectID.length > 0 ? runtime.projectID : undefined;
  if (workUnit === undefined || projectID === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "mission storage or project id is not wired");
  }
  const projectPath = asProjectPath(runtime.projectPath);
  if (projectPath === undefined) {
    throw new LocalToolError(tool, "runtime_unavailable", "the project path is not wired");
  }

  const hive = hiveFor(workUnit.db, projectPath);
  const epic = await hive.getCell(projectPath, epicID);
  if (epic === null) {
    throw new LocalToolError(tool, "conflict", `unknown epic ${epicID}`);
  }

  const cells = (await hive.queryCells(projectPath, { parent_id: epicID, limit: 500 })).filter(
    (cell) => cell.id !== epicID,
  );
  const { all, byCell } = await latestUnitsByCell(workUnit.db, projectID);
  const cellIDs = new Set(cells.map((cell) => cell.id));

  const agents: LegacyAgent[] = [];
  const counts = { running: 0, completed: 0, failed: 0, blocked: 0 };
  for (const cell of cells) {
    const unit = byCell.get(cell.id);
    const blockedBy: string[] = [];
    const dependencies = await hive.getDependencies(projectPath, cell.id);
    for (const dependency of dependencies) {
      const target = await hive.getCell(projectPath, dependency.depends_on_id);
      if (target === null || target.status !== "closed") blockedBy.push(dependency.depends_on_id);
    }
    const derived = derivedCellStatus({
      hiveStatus: unit === undefined ? (cell.status ?? null) : null,
      unit: unit ?? null,
      blockedBy,
    });
    switch (derived) {
      case "done":
        counts.completed++;
        break;
      case "failed":
        counts.failed++;
        break;
      case "blocked_by":
        counts.blocked++;
        break;
      case "not_started":
        break;
      default:
        counts.running++;
    }
    agents.push({
      bead_id: cell.id,
      agent_name: unit?.worker_agent ?? "",
      status: LEGACY_STATUS[derived],
      files: unit === undefined ? [] : effectiveCompletionFiles(unit),
      derived_status: derived,
      review_feedback: unit === undefined ? null : readReviewFeedback(unit),
    });
  }

  const unitRows: UnitRow[] = [];
  for (const unit of all) {
    if (unit.cell_id === null || !cellIDs.has(unit.cell_id)) continue;
    unitRows.push({
      unit_id: unit.id,
      cell_id: unit.cell_id,
      attempt: unit.attempt_no,
      state: unit.state,
      worker_agent: unit.worker_agent,
      files_touched: effectiveCompletionFiles(unit),
      effects: await effectsOf(workUnit.db, unit.id),
    });
  }
  unitRows.sort((left, right) => left.unit_id.localeCompare(right.unit_id));

  const total = agents.length;
  const output = {
    epic_id: epicID,
    total_agents: total,
    running: counts.running,
    completed: counts.completed,
    failed: counts.failed,
    blocked: counts.blocked,
    agents,
    last_update: new Date(runtime.now?.() ?? Date.now()).toISOString(),
    message_count: 0,
    progress_percent: total > 0 ? Math.round((counts.completed / total) * 100) : 0,
    units: unitRows,
  };

  return {
    output,
    content: [
      `epic ${epicID}: ${total} cells — ${counts.completed} completed, ${counts.running} running, ${counts.failed} failed, ${counts.blocked} blocked`,
      ...agents.map(
        (agent) =>
          `${agent.bead_id} ${agent.status} (${agent.derived_status})${agent.files.length > 0 ? ` — ${agent.files.join(", ")}` : ""}`,
      ),
    ].join("\n"),
  };
}
