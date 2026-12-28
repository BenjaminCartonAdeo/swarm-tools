/**
 * Mission creation service (`swarm_start_mission`, Lot 3 Task 20).
 *
 * Turns a confirmed `MissionDraft` into Hive cells plus the native mission:
 * epic, cells (with their dependency edges), mission row, frozen cell specs and
 * agent assignments. Nothing in this module spawns a process.
 *
 * `DatabaseAdapter.transaction` is optional (`swarm-mail`), so every step is
 * idempotent on its own identity: Hive cells dedupe on `operation_id`, the
 * mission row is found by its deterministic primary key, specs upsert on
 * `cell_id`, and assignments upsert on `(project, cell_id)`. A crash anywhere
 * therefore leaves a partial creation that the next call completes without
 * duplicates.
 */
import { createHash } from "node:crypto";

import { hiveFor } from "../hive-access.js";
import type { ProjectPath } from "../project-path.js";
import {
  agentCapabilities,
  canonicalAgentID,
  findRosterAgentByIdentity,
  loadProtocolRoster,
  protocolModeForAgent,
  resolveWorkerProtocol,
  SWARM_WORKER_AGENT_ID,
  type AgentCapabilities,
  type AgentProtocolMode,
  type ProtocolRosterRuntime,
} from "../roster.js";
import { emitDecision } from "../session-events.js";
import type { SwarmxRuntime } from "../types.js";
import { canonicalJson } from "../workunit/commands.js";
import {
  createMission,
  getMissionByPk,
  isCanonicalMissionId,
  MissionIdValidationError,
  type MissionBudgetPolicy,
} from "../workunit/mission.js";
import { saveCellSpec } from "../workunit/specs.js";
import { renderCellPrompt } from "./prompt.js";
import type { CellSpec, StartFlags } from "./types.js";

export interface MissionDraft {
  task: string;
  mode: "audit" | "dev";
  flags: StartFlags;
  jiraKey?: string;
  cells: CellSpec[];
  maxSpawns: number;
  perCellIterations: number;
}

export interface CreatedMission {
  missionId: string;
  epicId: string;
  cells: { key: string; cellId: string; agent: string }[];
}

/**
 * Creation refusal: the resolved worker agent is hidden, primary or absent
 * from the roster, so no dispatch could ever complete its cell.
 */
export class AgentNotDispatchableError extends Error {
  readonly cellKey: string;
  readonly agent: string;

  constructor(cellKey: string, agent: string) {
    super(
      `swarmx mission refused [agent_not_dispatchable]: cell ${cellKey} resolved agent ${JSON.stringify(agent)}, ` +
        "which is hidden, primary or absent from the roster; assign a dispatchable subagent before creating the mission",
    );
    this.name = "AgentNotDispatchableError";
    this.cellKey = cellKey;
    this.agent = agent;
  }
}

/** Stable identity of a draft: sha256 over its canonical JSON. */
export function missionDraftHash(draft: MissionDraft): string {
  return createHash("sha256").update(canonicalJson(draft)).digest("hex");
}

function budgetPolicyOf(draft: MissionDraft): MissionBudgetPolicy {
  return {
    total: draft.maxSpawns,
    perCellIterations: draft.perCellIterations,
    workerShare: null,
    version: 1,
  };
}

function metaJsonOf(draft: MissionDraft): string {
  return JSON.stringify({
    flags: draft.flags,
    jira_key: draft.jiraKey ?? null,
    per_cell_iterations: draft.perCellIterations,
  });
}

/**
 * Creates (or completes) the mission described by `draft`.
 *
 * Idempotent: a second call with the same draft returns the same mission, epic
 * and cell ids and adds no row.
 */
export async function createMissionFromDraft(
  runtime: SwarmxRuntime,
  input: {
    project: string;
    sessionId: string;
    projectPath: ProjectPath;
    draft: MissionDraft;
    agents: Readonly<Record<string, string>>;
  },
): Promise<CreatedMission> {
  const native = runtime.workUnit;
  if (native === undefined) {
    throw new Error("createMissionFromDraft requires the WorkUnit runtime (mission commands and database)");
  }
  const { db, commands } = native;
  const { draft } = input;
  const hash = missionDraftHash(draft);
  const missionId = `swarmx-${hash}`;
  if (!isCanonicalMissionId(missionId)) {
    throw new MissionIdValidationError(missionId);
  }
  const missionPk = `mission:${input.project}:${input.sessionId}:${missionId}`;
  const hive = hiveFor(db, input.projectPath);
  await hive.runMigrations(input.projectPath);

  // 1. Epic. `createCell` returns the existing cell for a known operation_id.
  const epic = await hive.createCell(input.projectPath, {
    title: draft.task,
    type: "epic",
    priority: 1,
    operation_id: `swarmx:${hash}:epic`,
  });

  // 2. Cells, in draft order, each with its own deterministic identity.
  const byKey = new Map<string, string>();
  for (const spec of draft.cells) {
    if (byKey.has(spec.key)) {
      throw new Error(`duplicate cell key in draft: ${spec.key}`);
    }
    const cell = await hive.createCell(input.projectPath, {
      title: spec.title,
      description: spec.description,
      type: "task",
      priority: 2,
      parent_id: epic.id,
      operation_id: `swarmx:${hash}:cell:${spec.key}`,
    });
    byKey.set(spec.key, cell.id);
  }

  // 3. Dependency edges, after every cell exists so order never matters.
  for (const spec of draft.cells) {
    const cellId = byKey.get(spec.key);
    if (cellId === undefined) throw new Error(`missing cell for key ${spec.key}`);
    for (const dependencyKey of spec.depends_on) {
      const dependsOnId = byKey.get(dependencyKey);
      if (dependsOnId === undefined) {
        throw new Error(`cell ${spec.key} depends on unknown cell ${dependencyKey}`);
      }
      const existing = await hive.getDependencies(input.projectPath, cellId);
      const already = existing.some(
        (dependency) => dependency.depends_on_id === dependsOnId && dependency.relationship === "blocks",
      );
      if (!already) {
        await hive.addDependency(input.projectPath, cellId, dependsOnId, "blocks");
      }
    }
  }

  const workerProtocol = resolveWorkerProtocol(runtime.workerProtocol);
  const roster = await loadProtocolRoster(runtime as ProtocolRosterRuntime);
  const prepared = draft.cells.map((spec) => {
    const cellId = byKey.get(spec.key);
    if (cellId === undefined) throw new Error(`missing cell for key ${spec.key}`);
    const requested = input.agents[spec.key] ?? spec.agent ?? "";
    const canonicalID = roster === undefined ? undefined : canonicalAgentID(roster, requested);
    const agent = canonicalID ?? requested;
    // Without a roster reader the native prompt stays the backwards-compatible
    // default. With a roster, the mode is resolved once here and persisted with
    // the frozen prompt: a tool-denied agent gets the broker contract, and a
    // hidden/primary/unknown agent refuses the whole creation (no dispatch).
    const protocolMode: AgentProtocolMode =
      roster === undefined || agent.trim().length === 0
        ? "native"
        : protocolModeForAgent(roster, agent);
    if (protocolMode === "refused") {
      throw new AgentNotDispatchableError(spec.key, agent);
    }
    const entry = roster === undefined ? undefined : findRosterAgentByIdentity(roster, agent);
    const capabilities: AgentCapabilities | null = entry === undefined ? null : agentCapabilities(entry);
    return { spec, cellId, agent, protocolMode, capabilities };
  });

  const consolidationCellId = `consolidation:${missionId}`;
  const consolidationAgentEntry =
    roster === undefined ? undefined : findRosterAgentByIdentity(roster, SWARM_WORKER_AGENT_ID);
  const consolidationAgent = consolidationAgentEntry?.id ?? SWARM_WORKER_AGENT_ID;
  const consolidationProtocolMode: AgentProtocolMode =
    consolidationAgentEntry === undefined ? "native" : agentCapabilities(consolidationAgentEntry).protocol_mode;
  const consolidationCapabilities =
    consolidationAgentEntry === undefined ? null : agentCapabilities(consolidationAgentEntry);
  const consolidationSpec: CellSpec = {
    key: "consolidation",
    title: `Consolidate ${epic.id}`,
    description: `Merge, summarize and verify the work of epic ${epic.id}.`,
    files: [],
    depends_on: [],
    agent: consolidationAgent,
    kind: "work",
  };
  const now = Date.now();

  // 4. Frozen specs BEFORE the mission row: an OPEN mission can therefore never
  //    exist without its full frozen spec set (cells + consolidation).
  for (const { spec, cellId, agent, protocolMode, capabilities } of prepared) {
    await saveCellSpec(db, {
      cellId,
      missionPk,
      specKey: spec.key,
      spec: { ...spec, agent },
      renderedPrompt: renderCellPrompt({
        spec: { ...spec, agent },
        cellId,
        epicId: epic.id,
        workerProtocol,
        protocolMode,
        perCellIterations: draft.perCellIterations,
        attempt: 1,
      }),
      protocolMode,
      agentCanonique: roster === undefined ? null : agent,
      capabilities,
      waived: [],
      createdAt: now,
    });
  }
  await saveCellSpec(db, {
    cellId: consolidationCellId,
    missionPk,
    specKey: "consolidation",
    spec: consolidationSpec,
    renderedPrompt: renderCellPrompt({
      spec: consolidationSpec,
      cellId: consolidationCellId,
      epicId: epic.id,
      workerProtocol,
      protocolMode: consolidationProtocolMode,
      perCellIterations: draft.perCellIterations,
      attempt: 1,
    }),
    protocolMode: consolidationProtocolMode,
    agentCanonique: roster === undefined ? null : consolidationAgent,
    capabilities: consolidationCapabilities,
    waived: [],
    createdAt: now,
  });

  // 5. Mission row. `createMission` refuses a second live mission, so a rerun
  //    reuses the row found under the deterministic primary key.
  const existingMission = await getMissionByPk(db, missionPk);
  const mission = existingMission ?? (await createMission(db, {
    project: input.project,
    sessionId: input.sessionId,
    missionId,
    epicId: epic.id,
    mode: draft.mode,
    budgetPolicy: budgetPolicyOf(draft),
    consolidation: { epicID: epic.id, cellID: consolidationCellId, status: "pending", createdAt: now },
  }));
  await db.query("UPDATE swarmx_missions SET meta_json = ? WHERE id = ?", [metaJsonOf(draft), mission.id]);

  // 6. Agent assignments (upsert on project + cell).
  const coordinator = { kind: "coordinator" as const, sessionId: input.sessionId };
  const created: CreatedMission["cells"] = [];
  for (const { spec, cellId, agent } of prepared) {
    if (agent.trim().length > 0) {
      await commands.assignCell(coordinator, { missionPk: mission.id, cellId, agent });
    }
    created.push({ key: spec.key, cellId, agent });
  }

  emitDecision(runtime.sessionEvents, {
    sessionID: input.sessionId,
    epicID: epic.id,
    decisionType: "mission_created",
    payload: {
      project: input.project,
      mission_id: mission.mission_id,
      mission_pk: mission.id,
      epic_id: epic.id,
      mode: draft.mode,
      cells: draft.cells.length,
      hash,
      ...(existingMission === null ? {} : { existing: true }),
    },
  });

  return { missionId, epicId: epic.id, cells: created };
}
