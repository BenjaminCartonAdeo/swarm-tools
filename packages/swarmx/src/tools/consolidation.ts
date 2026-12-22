/**
 * Consolidation cell helpers shared by `swarm_review_feedback` and the
 * `swarm_review` approval path.
 *
 * Behaviour is unchanged from the pre-split `catalog.ts` (Task 6, pass C2).
 */
import {
  canonicalAgentID,
  loadProtocolRoster,
  protocolModeForAgent,
  renderSubtaskPrompt,
  SWARM_WORKER_AGENT_ID,
} from "../roster";
import { isConsolidationCellFinished } from "../state";
import {
  LocalToolError,
  type ConsolidationState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
} from "../types";
import { getMission } from "../workunit/mission";
import { saveCellSpec, type CellSpecInput } from "../workunit/specs";
import type { EpicChildCell } from "./errors";
import { parseBackendObject } from "./errors";
import { listEpicChildCells, parseNativeConsolidation } from "./mission";
import { runToolForSession } from "./runtime";
import type { WorkUnitMissionScope } from "./runtime";

/** Deduplicated, non-empty file list; `renderSubtaskPrompt` refuses empties. */
function consolidationFiles(files: readonly string[]): string[] {
  const unique = [...new Set(files.map((file) => file.trim()).filter((file) => file.length > 0))];
  return unique.length === 0 ? ["(no specific files — use judgment)"] : unique;
}


/**
 * Arguments of the `hive_create` call that persists the consolidation cell.
 *
 * `parent_id` is mandatory: the consolidation cell must be a child of the epic
 * it consolidates, otherwise it is an orphan in the hive tree and never shows
 * up in `hive_cells({ parent_id: epicID })`.
 */
export function consolidationCreateArgs(input: {
  readonly title: string;
  readonly description: string;
  readonly epicID: string;
  readonly operationID?: string;
}): Record<string, unknown> {
  return {
    title: input.title,
    type: "task",
    description: input.description,
    parent_id: input.epicID,
    ...(input.operationID === undefined ? {} : { operation_id: input.operationID }),
  };
}

export function consolidationCellSpecInput(input: {
  readonly cellID: string;
  readonly missionPk: string;
  readonly title: string;
  readonly description: string;
  readonly files: readonly string[];
  readonly agent: string;
  readonly prompt: string;
  readonly protocolMode: ReturnType<typeof protocolModeForAgent>;
  readonly createdAt: number;
}): CellSpecInput {
  return {
    cellId: input.cellID,
    missionPk: input.missionPk,
    specKey: "consolidation",
    spec: {
      key: "consolidation",
      title: input.title,
      description: input.description,
      files: [...input.files],
      depends_on: [],
      agent: input.agent,
      kind: "work",
    },
    renderedPrompt: input.prompt,
    protocolMode: input.protocolMode,
    waived: [],
    createdAt: input.createdAt,
  };
}

/**
 * Creates, assigns and starts the consolidation cell, then renders its prompt.
 *
 * The plugin cannot spawn: it prepares the cell so the coordinator only has to
 * dispatch the returned prompt once.
 */
async function prepareConsolidationCell(
  runtime: SwarmxRuntime,
  assign: (cellID: string) => Promise<unknown>,
  scope: {
    readonly projectID: string;
    readonly sessionID: string;
    readonly epicID: string;
    readonly files: readonly string[];
    readonly missionPk: string;
    readonly missionID: string;
    readonly db: Parameters<typeof saveCellSpec>[0];
  },
  cells: readonly EpicChildCell[],
): Promise<{ readonly cellID: string; readonly prompt: string }> {
  const title = `Consolidate ${scope.epicID}`;
  const description = [
    `Merge, summarize and verify the work of epic ${scope.epicID}.`,
    "",
    "Approved cells:",
    ...cells.map(
      (cell) =>
        `- ${cell.id}${cell.title === undefined ? "" : `: ${cell.title}`} (${cell.status})`,
    ),
    "",
    "Re-run the affected tests and report the final verification.",
  ].join("\n");
  const files = consolidationFiles(scope.files);

  const created = await runToolForSession(
    runtime,
    "hive_create",
    consolidationCreateArgs({
      title,
      description,
      epicID: scope.epicID,
      operationID: `swarmx:${scope.missionID}:consolidation`,
    }),
    scope.sessionID,
    60_000,
  );
  const cellID = parseBackendObject(created).id;
  if (typeof cellID !== "string" || cellID.length === 0) {
    throw new LocalToolError(
      "swarm_review_feedback",
      "runtime_unavailable",
      "hive_create returned no consolidation cell id",
    );
  }
  const roster = await loadProtocolRoster(runtime);
  const agent = canonicalAgentID(roster ?? [], SWARM_WORKER_AGENT_ID) ?? SWARM_WORKER_AGENT_ID;
  const protocolMode = roster === undefined ? "native" : protocolModeForAgent(roster, agent);
  if (protocolMode === "refused") {
    // The deterministic operation_id lets a retry reuse a cell hive_create may already have created.
    throw new LocalToolError(
      "swarm_review_feedback",
      "runtime_unavailable",
      `agent ${agent} cannot receive the consolidation cell`,
    );
  }
  const prompt = renderSubtaskPrompt({
    cellID,
    epicID: scope.epicID,
    agent,
    title,
    description,
    files,
    ...(runtime.workerProtocol === undefined ? {} : { protocol: runtime.workerProtocol }),
  });
  await saveCellSpec(scope.db, consolidationCellSpecInput({
    cellID,
    missionPk: scope.missionPk,
    title,
    description,
    files,
    agent,
    prompt,
    protocolMode,
    createdAt: Date.now(),
  }));
  await assign(cellID);
  try {
    await runToolForSession(runtime, "hive_start", { id: cellID }, scope.sessionID, 60_000);
  } catch {
    // Best effort: the coordinator can start the cell before dispatching it. swarmx: intentional-swallow optional hive_start
  }

  return { cellID, prompt };
}

/** Native consolidation: prepare once all epic cells are finished, complete when its own cell is approved. */
export async function nativeConsolidation(
  runtime: SwarmxRuntime,
  scope: WorkUnitMissionScope,
  input: { readonly taskID: string; readonly epicID: string; readonly files: readonly string[]; readonly agentID: string },
): Promise<ConsolidationState | undefined> {
  const actor = { kind: "coordinator" as const, sessionId: scope.sessionID };
  const mission = await getMission(scope.runtime.db, scope.projectID, scope.sessionID);
  if (mission === null || mission.state !== "OPEN") return undefined;
  const current = parseNativeConsolidation(mission.consolidation_json);
  if (current !== undefined) {
    if (current.cellID !== input.taskID || current.status === "completed") return current;
    const completed: ConsolidationState = { ...current, status: "completed" };
    await scope.runtime.commands.setConsolidation(actor, {
      missionPk: mission.id, expectedFence: Number(mission.fence), consolidation: completed,
    });
    return completed;
  }
  const cells = (await listEpicChildCells(runtime, scope.sessionID, input.epicID))
    .filter((cell) => cell.id !== input.epicID);
  if (cells.length === 0 || cells.some((cell) => !isConsolidationCellFinished(cell.status))) return undefined;
  const prepared = await prepareConsolidationCell(
    runtime,
    (cellID) => scope.runtime.commands.assignCell(actor, { missionPk: mission.id, cellId: cellID, agent: input.agentID }),
    {
      projectID: scope.projectID,
      sessionID: scope.sessionID,
      epicID: input.epicID,
      files: input.files,
      missionPk: mission.id,
      missionID: mission.mission_id,
      db: scope.runtime.db,
    },
    cells,
  );
  const consolidation: ConsolidationState = {
    epicID: input.epicID,
    cellID: prepared.cellID,
    status: "ready",
    prompt: prepared.prompt,
    createdAt: Date.now(),
  };
  const fresh = await getMission(scope.runtime.db, scope.projectID, scope.sessionID);
  if (fresh === null) return undefined;
  await scope.runtime.commands.setConsolidation(actor, {
    missionPk: fresh.id, expectedFence: Number(fresh.fence), consolidation,
  });
  return consolidation;
}
