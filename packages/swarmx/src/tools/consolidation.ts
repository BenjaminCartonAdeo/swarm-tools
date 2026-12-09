/**
 * Consolidation cell helpers shared by `swarm_review_feedback` and the
 * `swarm_review` approval path.
 *
 * Behaviour is unchanged from the pre-split `catalog.ts` (Task 6, pass C2).
 */
import { renderSubtaskPrompt, SWARM_WORKER_AGENT_ID } from "../roster";
import { isConsolidationCellFinished } from "../state";
import {
  LocalToolError,
  type ConsolidationState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
} from "../types";
import { getMission } from "../workunit/mission";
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
}): Record<string, unknown> {
  return {
    title: input.title,
    type: "task",
    description: input.description,
    parent_id: input.epicID,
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
    consolidationCreateArgs({ title, description, epicID: scope.epicID }),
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
  await assign(cellID);
  try {
    await runToolForSession(runtime, "hive_start", { id: cellID }, scope.sessionID, 60_000);
  } catch {
    // Best effort: the coordinator can start the cell before dispatching it. swarmx: intentional-swallow optional hive_start
  }

  const prompt = renderSubtaskPrompt({
    cellID,
    epicID: scope.epicID,
    agent: SWARM_WORKER_AGENT_ID,
    title,
    description,
    files,
    ...(runtime.workerProtocol === undefined ? {} : { protocol: runtime.workerProtocol }),
  });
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
    { projectID: scope.projectID, sessionID: scope.sessionID, epicID: input.epicID, files: input.files },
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
