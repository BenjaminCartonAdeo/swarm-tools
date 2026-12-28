/**
 * Consolidation cell helpers shared by the review approval path and the
 * native finish path.
 */
import {
  canonicalAgentID,
  findRosterAgentByIdentity,
  agentCapabilities,
  loadProtocolRoster,
  protocolModeForAgent,
  renderSubtaskPrompt,
  SWARM_WORKER_AGENT_ID,
  type AgentCapabilities,
  type AgentProtocolMode,
} from "../roster";
import { hiveFor } from "../hive-access";
import { asProjectPath } from "../project-path";
import { cellMarker } from "../start/prompt";
import { isConsolidationCellFinished } from "../state";
import {
  LocalToolError,
  type ConsolidationState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
} from "../types";
import { getMission } from "../workunit/mission";
import { loadCellSpec, saveCellSpec, type CellSpecInput, type CellSpecRow } from "../workunit/specs";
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

/** Stable spec identity of an epic's consolidation spec, frozen at mission creation. */
export function consolidationSpecCellId(missionId: string): string {
  return `consolidation:${missionId}`;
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
  readonly protocolMode: AgentProtocolMode;
  readonly agentCanonique?: string | null;
  readonly capabilities?: AgentCapabilities | null;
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
    agentCanonique: input.agentCanonique ?? null,
    capabilities: input.capabilities ?? null,
    waived: [],
    createdAt: input.createdAt,
  };
}

export interface FrozenConsolidationSpec {
  readonly title: string;
  readonly description: string;
  readonly files: string[];
}

function defaultConsolidationDescription(epicID: string, cells: readonly EpicChildCell[]): string {
  return [
    `Merge, summarize and verify the work of epic ${epicID}.`,
    "",
    "Approved cells:",
    ...cells.map(
      (cell) =>
        `- ${cell.id}${cell.title === undefined ? "" : `: ${cell.title}`} (${cell.status})`,
    ),
    "",
    "Re-run the affected tests and report the final verification.",
  ].join("\n");
}

/** Title, description and file list of the consolidation cell, frozen when available. */
export function frozenConsolidationSpec(
  scope: { readonly epicID: string; readonly files: readonly string[] },
  cells: readonly EpicChildCell[],
  frozen: CellSpecRow | null,
): FrozenConsolidationSpec {
  return {
    title: frozen?.spec.title ?? `Consolidate ${scope.epicID}`,
    description: frozen?.spec.description ?? defaultConsolidationDescription(scope.epicID, cells),
    files: frozen === null ? consolidationFiles(scope.files) : consolidationFiles(frozen.spec.files),
  };
}

export function promptForCell(frozen: CellSpecRow, frozenCellID: string, cellID: string, epicID: string): string {
  const frozenMarker = cellMarker(frozenCellID, epicID);
  if (frozen.renderedPrompt.includes(frozenMarker)) {
    return frozen.renderedPrompt.replace(frozenMarker, cellMarker(cellID, epicID));
  }
  return frozen.renderedPrompt.includes(frozenCellID)
    ? frozen.renderedPrompt.split(frozenCellID).join(cellID)
    : renderSubtaskPrompt({
        cellID,
        epicID,
        agent: frozen.spec.agent ?? "",
        title: frozen.spec.title,
        description: frozen.spec.description,
        files: consolidationFiles(frozen.spec.files),
      });
}

export interface ConsolidationAgentChoice {
  readonly agent: string;
  readonly protocolMode: AgentProtocolMode;
  readonly capabilities: AgentCapabilities | null;
}

/** Resolves the consolidation agent/protocol from the frozen spec or the live roster. */
export async function resolveConsolidationAgent(
  runtime: SwarmxRuntime,
  tool: string,
  frozen: CellSpecRow | null,
): Promise<ConsolidationAgentChoice> {
  if (frozen !== null) {
    return {
      agent: frozen.spec.agent ?? SWARM_WORKER_AGENT_ID,
      protocolMode: frozen.protocolMode === "refused" ? "native" : frozen.protocolMode,
      capabilities: frozen.capabilities,
    };
  }
  const roster = await loadProtocolRoster(runtime);
  const agent = canonicalAgentID(roster ?? [], SWARM_WORKER_AGENT_ID) ?? SWARM_WORKER_AGENT_ID;
  const protocolMode = roster === undefined ? "native" : protocolModeForAgent(roster, agent);
  const entry = roster === undefined ? undefined : findRosterAgentByIdentity(roster, agent);
  if (protocolMode === "refused") {
    throw new LocalToolError(
      tool,
      "runtime_unavailable",
      `agent ${agent} cannot receive the consolidation cell`,
    );
  }
  return {
    agent,
    protocolMode,
    capabilities: entry === undefined ? null : agentCapabilities(entry),
  };
}

export interface ConsolidationCellScope {
  readonly sessionID: string;
  readonly epicID: string;
  readonly missionID: string;
  readonly tool: string;
  readonly db: Parameters<typeof saveCellSpec>[0];
}

/** Creates the consolidation cell via the Hive adapter, falling back to `hive_create`. */
export async function ensureHiveCell(
  runtime: SwarmxRuntime,
  scope: ConsolidationCellScope,
  args: Record<string, unknown>,
  title: string,
  description: string,
): Promise<string> {
  let cellID: string | undefined;
  const projectPath = runtime.projectPath === undefined ? undefined : asProjectPath(runtime.projectPath);
  if (projectPath !== undefined) {
    try {
      const adapter = hiveFor(scope.db, projectPath);
      const cell = await adapter.createCell(projectPath, {
        title,
        description,
        type: "task",
        priority: 2,
        parent_id: scope.epicID,
        operation_id: `swarmx:${scope.missionID}:consolidation`,
      });
      cellID = cell.id;
    } catch {
      // swarmx: intentional-swallow unit-test rigs without the Hive schema keep the runTool fallback.
    }
  }
  if (cellID === undefined) {
    const created = await runToolForSession(runtime, "hive_create", args, scope.sessionID, 60_000);
    const id = parseBackendObject(created).id;
    if (typeof id === "string" && id.length > 0) cellID = id;
  }
  if (cellID === undefined) {
    throw new LocalToolError(
      scope.tool,
      "runtime_unavailable",
      "hive_create returned no consolidation cell id",
    );
  }
  return cellID;
}

/**
 * Creates, assigns and starts the consolidation cell, then renders or reuses
 * its frozen prompt.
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
    readonly tool: string;
    readonly db: Parameters<typeof saveCellSpec>[0];
  },
  cells: readonly EpicChildCell[],
): Promise<{ readonly cellID: string; readonly prompt: string }> {
  const frozenCellID = consolidationSpecCellId(scope.missionID);
  const frozen = await loadCellSpec(scope.db, frozenCellID);
  const { title, description, files } = frozenConsolidationSpec(scope, cells, frozen);
  const args = consolidationCreateArgs({
    title,
    description,
    epicID: scope.epicID,
    operationID: `swarmx:${scope.missionID}:consolidation`,
  });
  const cellID = await ensureHiveCell(runtime, scope, args, title, description);
  const { agent, protocolMode, capabilities } = await resolveConsolidationAgent(
    runtime,
    scope.tool,
    frozen,
  );
  const prompt = frozen === null
    ? renderSubtaskPrompt({
        cellID,
        epicID: scope.epicID,
        agent,
        title,
        description,
        files,
        ...(runtime.workerProtocol === undefined ? {} : { protocol: runtime.workerProtocol }),
      })
    : promptForCell(frozen, frozenCellID, cellID, scope.epicID);
  await saveCellSpec(scope.db, consolidationCellSpecInput({
    cellID,
    missionPk: scope.missionPk,
    title,
    description,
    files,
    agent,
    prompt,
    protocolMode,
    agentCanonique: frozen?.agentCanonique ?? null,
    capabilities,
    createdAt: frozen?.createdAt ?? Date.now(),
  }));
  // Keep exactly one frozen consolidation spec per mission: the stable
  // `consolidation:<mission_id>` row is replaced by the materialized cell row.
  if (frozen !== null && frozen.cellId !== cellID) {
    await scope.db.query("DELETE FROM swarmx_cell_specs WHERE cell_id = ? AND mission_pk = ?", [
      frozen.cellId,
      scope.missionPk,
    ]);
  }
  await assign(cellID);
  try {
    await runToolForSession(runtime, "hive_start", { id: cellID }, scope.sessionID, 60_000);
  } catch {
    // Best effort: the coordinator can start the cell before dispatching it. swarmx: intentional-swallow optional hive_start
  }

  return { cellID, prompt };
}

type MissionRecord = NonNullable<Awaited<ReturnType<typeof getMission>>>;

async function settleExistingConsolidation(
  actor: { readonly kind: "coordinator"; readonly sessionId: string },
  scope: WorkUnitMissionScope,
  mission: MissionRecord,
  current: ConsolidationState,
  taskID: string,
): Promise<ConsolidationState> {
  if (current.cellID !== taskID || current.status === "completed") return current;
  const completed: ConsolidationState = { ...current, status: "completed" };
  await scope.runtime.commands.setConsolidation(actor, {
    missionPk: mission.id, expectedFence: Number(mission.fence), consolidation: completed,
  });
  return completed;
}

/** Native consolidation: prepare once all epic cells are finished, complete when its own cell is approved. */
export async function nativeConsolidation(
  runtime: SwarmxRuntime,
  scope: WorkUnitMissionScope,
  input: {
    readonly taskID: string;
    readonly epicID: string;
    readonly files: readonly string[];
    readonly agentID: string;
    readonly tool?: string;
  },
): Promise<ConsolidationState | undefined> {
  const actor = { kind: "coordinator" as const, sessionId: scope.sessionID };
  const tool = input.tool ?? "swarm_finish";
  const mission = await getMission(scope.runtime.db, scope.projectID, scope.sessionID);
  if (mission === null || mission.state !== "OPEN") return undefined;
  const current = parseNativeConsolidation(mission.consolidation_json);
  if (current !== undefined) {
    return settleExistingConsolidation(actor, scope, mission, current, input.taskID);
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
      tool,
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
