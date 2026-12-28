/**
 * Mission creation primitives shared by the start-mission entry points.
 *
 * `mission-tool.ts` (the fresh-draft path) and `mission-confirm.ts` (the
 * confirmation path) both create missions from a stored draft. This module owns
 * that seam so neither of them has to import the other: the dependency graph is
 * `mission-tool` → { `mission-create`, `mission-confirm` } → `mission-create`.
 */
import type { DatabaseAdapter } from "swarm-mail";

import { createMissionFromDraft, missionDraftHash, type CreatedMission, type MissionDraft } from "./create.js";
import { cellMarker } from "./prompt.js";
import type { PreflightCheck } from "./preflight.js";
import type { BudgetPlan } from "./rules.js";
import type { CellKind, CellSpec, Violation } from "./types.js";
import { renderCellTable } from "./mission-cells.js";
import type { ProjectPath } from "../project-path.js";
import {
  findRosterAgentByIdentity,
  protocolModeForAgent,
  resolveAgent,
  type AgentProtocolMode,
  type RosterAgent,
} from "../roster.js";
import type { DispatchAgentInfo, SwarmxRuntime } from "../types.js";
import { deleteDraft } from "../workunit/drafts.js";
import { MissionConflictError } from "../workunit/mission.js";
import type { Mission } from "../workunit/schema.js";
import { listCellSpecs, loadCellSpec } from "../workunit/specs.js";
import { LocalToolError } from "../types.js";
import type { NextAction } from "../workunit/next-actions.js";

export const TOOL = "swarm_start_mission";

/** Reason recorded when a zero-work budget shell is superseded by a mission start. */
const EMPTY_BUDGET_SHELL_REASON = "empty budget shell superseded by swarm_start_mission";

/** Inputs needed to guard a mission start against other live missions. */
export interface MissionStartGuardInput {
  readonly runtime: SwarmxRuntime;
  readonly db: DatabaseAdapter;
  readonly project: string;
  readonly sessionId: string;
  readonly incomingMissionId: string;
}

interface LiveMissionRow {
  id: string;
  mission_id: string;
  state: string;
}

async function queryLiveMissions(input: MissionStartGuardInput): Promise<LiveMissionRow[]> {
  const result = await input.db.query<LiveMissionRow>(
    `SELECT id, mission_id, state FROM swarmx_missions
     WHERE project = ? AND session_id = ? AND state IN ('OPEN', 'CLOSING')
       AND mission_id != ?`,
    [input.project, input.sessionId, input.incomingMissionId],
  );
  return result.rows;
}

export async function missionHasWork(db: DatabaseAdapter, missionPk: string): Promise<boolean> {
  const counts = await db.query<{ units: number; specs: number; assignments: number }>(
    `SELECT
       (SELECT COUNT(id) FROM swarmx_work_units WHERE mission_pk = ?) AS units,
       (SELECT COUNT(cell_id) FROM swarmx_cell_specs WHERE mission_pk = ?) AS specs,
       (SELECT COUNT(cell_id) FROM swarmx_legacy_assignments WHERE mission_pk = ?) AS assignments`,
    [missionPk, missionPk, missionPk],
  );
  const count = counts.rows[0];
  return (
    count === undefined ||
    Number(count.units) + Number(count.specs) + Number(count.assignments) > 0
  );
}

export async function cancelEmptyMission(
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  sessionId: string,
  missionPk: string,
): Promise<boolean> {
  try {
    await native.commands.cancel(
      { kind: "coordinator", sessionId },
      { missionPk, reason: EMPTY_BUDGET_SHELL_REASON },
    );
    return true;
  } catch {
    // swarmx: intentional-swallow a concurrent close wins; the final guard below still holds.
    return false;
  }
}

interface LiveMissionScan {
  readonly blocking: LiveMissionRow | undefined;
  readonly cancelled: boolean;
}

async function scanLiveMissions(
  db: DatabaseAdapter,
  native: NonNullable<SwarmxRuntime["workUnit"]> | undefined,
  sessionId: string,
  live: readonly LiveMissionRow[],
): Promise<LiveMissionScan> {
  let blocking: LiveMissionRow | undefined;
  let cancelled = false;
  for (const row of live) {
    const hasWork = native === undefined ? true : await missionHasWork(db, row.id);
    if (hasWork) {
      blocking ??= row;
      continue;
    }
    if (native !== undefined && (await cancelEmptyMission(native, sessionId, row.id))) cancelled = true;
  }
  return { blocking, cancelled };
}

function liveMissionConflictError(blocking: LiveMissionRow): LocalToolError {
  return new LocalToolError(
    TOOL,
    "conflict",
    `the session already has an ${blocking.state} mission (${blocking.mission_id}) for a different mission; finish or abandon it with swarm_finish before starting another`,
    [
      { tool: "swarm_mission_status", why: "Inspect the live mission before replacing it." },
      { tool: "swarm_finish", args: { abandon: true }, why: "Abandon the live mission, then start the new one." },
    ],
  );
}

/**
 * Guards a mission start against other live missions for the same session.
 *
 * Zero-work live missions (a `swarm_set_budget` shell or a migrated legacy
 * mission with an epic but no native work) have nothing in flight and are
 * cancelled first so the documented `set_budget` → `start_mission` sequence
 * works. Any remaining live mission is a conflict; when the WorkUnit runtime
 * is unavailable, cancellation cannot be attempted and every live mission
 * blocks.
 */
export async function guardMissionStart(input: MissionStartGuardInput): Promise<void> {
  const { runtime, db, sessionId } = input;
  const live = await queryLiveMissions(input);
  const scan = await scanLiveMissions(db, runtime.workUnit, sessionId, live);
  const blocking = scan.cancelled
    ? ((await queryLiveMissions(input))[0] ?? scan.blocking)
    : scan.blocking;
  if (blocking === undefined) return;
  throw liveMissionConflictError(blocking);
}


export interface StartMissionInput {
  raw_args?: string;
  task?: string;
  cells?: readonly CellSpec[];
  plan_path?: string;
  jira_key?: string;
  allow_dirty?: boolean;
  dirty_reason?: string;
  mode?: "audit" | "dev";
  confirm?: string;
  accept_risk?: boolean;
  decisions?: Record<string, { agent: string; reason: string }>;
}

export interface StartMissionCell {
  key: string;
  cell_id?: string;
  agent: string | null;
  kind: CellKind;
  title?: string;
  depends_on?: readonly string[];
  files?: readonly string[];
}

export interface StartMissionOutput {
  status: "invalid" | "needs_confirmation" | "needs_decisions" | "created" | "stale_draft";
  hash?: string;
  violations: Violation[];
  warnings: string[];
  budget?: BudgetPlan;
  preflight?: PreflightCheck[];
  cells?: StartMissionCell[];
  mission?: { mission_id: string; epic_id: string };
  summary: string;
  next_actions: NextAction[];
}

/** Everything the creation and confirmation paths need from `handleStartMission`. */
export interface MissionToolDeps {
  runtime: SwarmxRuntime;
  db: DatabaseAdapter;
  project: string;
  sessionId: string;
  projectPath: ProjectPath;
  referenceMode: boolean;
}

export function emptyOutput(status: StartMissionOutput["status"], summary: string): StartMissionOutput {
  return { status, violations: [], warnings: [], summary, next_actions: [] };
}

export async function loadRoster(runtime: SwarmxRuntime): Promise<readonly RosterAgent[]> {
  const reader = runtime.listAgents;
  if (reader === undefined) return [];
  const listed = await reader();
  // V2 agents API returns either an array or `{data: [...]}`; both are accepted.
  const raw = Array.isArray(listed)
    ? (listed as readonly DispatchAgentInfo[])
    : (listed as { readonly data: readonly DispatchAgentInfo[] }).data;
  return raw.map((agent) => ({
    id: agent.id,
    name: agent.name,
    ...(agent.description === undefined ? {} : { description: agent.description }),
    mode: agent.mode,
    hidden: agent.hidden,
    ...(agent.permissions === undefined ? {} : { permissions: agent.permissions }),
  }));
}

/**
 * Refuses worker agents that can never receive a subtask.
 *
 * A tool-denied agent is not a violation: it runs in broker mode and the
 * coordinator captures its result through `swarm_worker_result`. A hidden,
 * primary or unknown agent is `refused` and blocks mission creation. An empty
 * roster means the host exposes no agent list at all: dispatchability cannot be
 * verified, so the backwards-compatible native default applies.
 */
export function workerPermissionViolations(
  agents: Readonly<Record<string, string>>,
  roster: readonly RosterAgent[],
): Violation[] {
  if (roster.length === 0) return [];
  const violations: Violation[] = [];
  for (const [cellKey, agentID] of Object.entries(agents)) {
    const entry = findRosterAgentByIdentity(roster, agentID);
    if (entry === undefined) {
      violations.push({
        code: "agent_not_dispatchable",
        cells: [cellKey],
        message: `agent ${agentID} is not in the roster; register it or assign a dispatchable agent`,
      });
      continue;
    }
    if (entry.hidden || entry.mode === "primary") {
      violations.push({
        code: "agent_not_dispatchable",
        cells: [cellKey],
        message: `agent ${agentID} is ${entry.hidden ? "hidden" : "primary"} and cannot receive subtasks; assign a subagent instead`,
      });
    }
  }
  return violations;
}

export function resolveAgents(
  cells: readonly CellSpec[],
  roster: readonly RosterAgent[],
  decisions: Readonly<Record<string, { agent: string; reason: string }>> | undefined,
): {
  agents: Record<string, string>;
  protocolModes: Record<string, AgentProtocolMode>;
  unresolved: string[];
} {
  const agents: Record<string, string> = {};
  const protocolModes: Record<string, AgentProtocolMode> = {};
  const unresolved: string[] = [];
  for (const cell of cells) {
    const decided = decisions?.[cell.key]?.agent.trim();
    const explicit = cell.agent?.trim();
    const resolved =
      decided !== undefined && decided.length > 0
        ? decided
        : explicit !== undefined && explicit.length > 0
          ? explicit
          : resolveAgent({ title: cell.title, files: cell.files }, roster).agent;
    if (resolved === null || resolved.length === 0) {
      unresolved.push(cell.key);
      continue;
    }
    agents[cell.key] = resolved;
    protocolModes[cell.key] =
      roster.length === 0 ? "native" : protocolModeForAgent(roster, resolved);
  }
  return { agents, protocolModes, unresolved };
}

export function words(text: string, limit = 5): string {
  return text.trim().split(/\s+/).slice(0, limit).join(" ") || text.trim();
}

export async function dispatchActions(
  db: DatabaseAdapter,
  cells: readonly { cell: CellSpec; cellId: string; agent: string | null }[],
  epicId: string,
  referenceMode: boolean,
): Promise<NextAction[]> {
  const actions: NextAction[] = [];
  for (const { cell, cellId, agent } of cells) {
    if (cell.depends_on.length > 0) continue;
    const prompt = referenceMode
      ? cellMarker(cellId, epicId)
      : ((await loadCellSpec(db, cellId))?.renderedPrompt ?? "");
    actions.push({
      tool: "subagent",
      args: {
        agent: agent ?? "",
        description: words(cell.title),
        prompt,
        cell_id: cellId,
      },
      why: `Dispatch ${cell.key}: its dependencies are empty.`,
    });
  }
  return actions;
}

export function createdOutput(
  db: DatabaseAdapter,
  missionId: string,
  epicId: string,
  hash: string,
  cells: readonly { cell: CellSpec; cellId: string; agent: string | null }[],
  referenceMode: boolean,
  warnings: readonly string[],
): StartMissionOutput {
  const cellView: StartMissionCell[] = cells.map(({ cell, cellId, agent }) => ({
    key: cell.key,
    cell_id: cellId,
    agent,
    kind: cell.kind,
    title: cell.title,
    depends_on: cell.depends_on,
    files: cell.files,
  }));
  const ready = cells.filter(({ cell }) => cell.depends_on.length === 0).length;
  return {
    status: "created",
    hash,
    violations: [],
    warnings: [...warnings],
    cells: cellView,
    mission: { mission_id: missionId, epic_id: epicId },
    summary: `Created mission ${missionId} (${cells.length} cells); ${ready} ready to dispatch.\n\n${renderCellTable(cellView)}\n\nMission ${missionId} / epic ${epicId}`,
    next_actions: [],
  };
}

export async function createFromDraft(
  runtime: SwarmxRuntime,
  projectPath: ProjectPath,
  project: string,
  sessionId: string,
  draft: MissionDraft,
  agents: Readonly<Record<string, string>>,
  db: DatabaseAdapter,
  referenceMode: boolean,
  warnings: readonly string[],
): Promise<StartMissionOutput> {
  let created: CreatedMission;
  try {
    created = await createMissionFromDraft(runtime, { project, sessionId, projectPath, draft, agents });
  } catch (error) {
    if (error instanceof MissionConflictError) {
      return {
        ...emptyOutput("invalid", `${error.message}; finish or abandon the live mission before starting another.`),
        warnings: [...warnings],
        next_actions: [
          { tool: "swarm_mission_status", why: "Inspect the live mission's units and blockers." },
          { tool: "swarm_finish", args: { abandon: true }, why: "Abandon the live mission before starting a new one." },
        ],
      };
    }
    throw error;
  }

  const byKey = new Map(created.cells.map((entry) => [entry.key, entry]));
  const cells = draft.cells.map((cell) => {
    const entry = byKey.get(cell.key);
    return {
      cell,
      cellId: entry?.cellId ?? "",
      agent: entry !== undefined && entry.agent.trim().length > 0 ? entry.agent : null,
    };
  });
  const output = createdOutput(db, created.missionId, created.epicId, missionDraftHash(draft), cells, referenceMode, warnings);
  output.next_actions = await dispatchActions(db, cells, created.epicId, referenceMode);
  await deleteDraft(db, project, sessionId);
  return output;
}

export async function createdFromExisting(
  db: DatabaseAdapter,
  mission: Mission,
  hash: string,
  referenceMode: boolean,
): Promise<StartMissionOutput> {
  const specs = (await listCellSpecs(db, mission.id))
    .filter((spec) => spec.specKey !== "consolidation")
    .sort((left, right) => left.createdAt - right.createdAt);
  const cells = specs.map((spec) => ({
    cell: spec.spec,
    cellId: spec.cellId,
    agent: spec.spec.agent ?? null,
  }));
  const output = createdOutput(db, mission.mission_id, mission.epic_id ?? "", hash, cells, referenceMode, []);
  output.next_actions = await dispatchActions(db, cells, mission.epic_id ?? "", referenceMode);
  return output;
}
