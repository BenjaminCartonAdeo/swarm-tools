import { AsyncLocalStorage } from "node:async_hooks";

import { DEFAULT_WORKER_SHARE, isConsolidationCellFinished } from "../state";
import {
  LocalToolError,
  type ConsolidationState,
  type MissionMode,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import {
  MissionConflictError,
  MissionPolicyValidationError,
  listUnits,
} from "../workunit/mission";
import { emitDecision } from "../session-events";
import { projectMission } from "../workunit/projection";
import type { Mission, WorkUnit } from "../workunit/schema";
import { MissionNotDrainedError } from "../workunit/store";
import {
  nativeConflict,
  optionalNumberInput,
  optionalStringInput,
  parseBackendObject,
  type EpicChildCell,
} from "./errors";
import { listEpicChildCells, parseNativeConsolidation } from "./mission";
import {
  nativeEvidence,
  requireWorkUnitMissionScope,
  requireWorkUnitRuntime,
  resolveProjectID,
  resolveProjectRoot,
  resolveSessionID,
  runToolForSession,
} from "./runtime";

export async function runSetBudget(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const modeInput = optionalStringInput("swarm_set_budget", input, "mode");
  if (modeInput !== undefined && modeInput !== "audit" && modeInput !== "dev") {
    throw new LocalToolError("swarm_set_budget", "invalid_input", "mode must be 'audit' or 'dev'");
  }
  const mode: MissionMode = modeInput ?? "dev";
  const maxSpawns =
    optionalNumberInput("swarm_set_budget", input, "max_spawns") ?? (mode === "audit" ? 10 : 20);
  const maxIterations = optionalNumberInput("swarm_set_budget", input, "max_iterations") ?? 3;
  return runNativeSetBudget(runtime, context, requireWorkUnitRuntime("swarm_set_budget", runtime), mode, maxSpawns, maxIterations);
}

async function runNativeSetBudget(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  mode: MissionMode,
  maxSpawns: number,
  maxIterations: number,
): Promise<ToolExecuteResult> {
  const tool = "swarm_set_budget";
  const projectID = resolveProjectID(runtime);
  const sessionID = resolveSessionID(runtime, context);
  if (projectID === undefined) throw new LocalToolError(tool, "runtime_unavailable", "project id is not wired");
  if (sessionID === undefined) throw new LocalToolError(tool, "runtime_unavailable", "no session id in the tool context");
  let mission: Mission;
  try {
    mission = await native.commands.setBudget({ kind: "coordinator", sessionId: sessionID }, {
      project: projectID,
      sessionId: sessionID,
      mode,
      budgetPolicy: {
        total: maxSpawns,
        perCellIterations: maxIterations,
        workerShare: { agent: "swarm-worker", maxFraction: DEFAULT_WORKER_SHARE },
        version: 1,
      },
    });
  } catch (error) {
    if (error instanceof MissionConflictError) {
      throw new LocalToolError(
        tool,
        "conflict",
        `swarmx: mission budget already set for session ${sessionID}; ` +
          "the budget is fixed once per mission — run swarm_finish before setting a new one",
      );
    }
    if (error instanceof MissionPolicyValidationError) throw new LocalToolError(tool, "invalid_input", error.message);
    throw error;
  }
  const state = projectMission({ mission, units: [], assignments: [] });
  return {
    output: { sessionID, mode: state.mode, active: state.active, budget: state.budget },
    content:
      `Budget fixed: mode=${state.mode} max_spawns=${state.budget.maxSpawns} ` +
      `max_iterations=${state.budget.maxIterations}`,
  };
}

/**
 * Refuses `swarm_finish` while an epic still owes its consolidation.
 *
 * Rule: an epic with more than one work cell must be consolidated (a
 * `completed` consolidation) before the mission closes — but only when at least
 * one work cell is actually completed (unit `DONE`, or closed-done in the hive).
 * A mission whose cells were all refused or never dispatched has nothing to
 * consolidate, so an unsuccessful mission can always be closed.
 *
 * Read-only and best effort: when `hive_cells` is unavailable the finish is
 * allowed — a backend read failure must not deadlock the coordinator. The
 * consolidation cell itself is not counted as a work cell.
 */
/** A close reason that means "this cell landed"; anchored so `incomplete`/`not done` never match. */
const CLOSED_DONE_REASON = /^(done|completed?|finished|shipped|merged)\b/i;

function isClosedDoneWorkCell(cell: EpicChildCell): boolean {
  const status = cell.status.trim().toLowerCase();
  if (status !== "closed" && status !== "completed" && status !== "done") return false;
  const reason = (cell.closedReason ?? "").trim();
  // An empty reason says nothing; only a unit in state `DONE` may claim the cell.
  return reason.length > 0 && CLOSED_DONE_REASON.test(reason);
}

async function assertConsolidationComplete(
  runtime: SwarmxRuntime,
  sessionID: string,
  consolidationState: ConsolidationState | undefined,
  units: readonly WorkUnit[],
): Promise<void> {
  const epicIDs = new Set<string>();
  if (consolidationState !== undefined) epicIDs.add(consolidationState.epicID);
  for (const unit of units) {
    const epicID = unit.evidence_json === null ? undefined : nativeEvidence(unit)?.epicID;
    if (epicID !== undefined && epicID.length > 0) epicIDs.add(epicID);
  }
  const doneCellIDs = new Set(
    units.flatMap((unit) => (unit.state === "DONE" && unit.cell_id !== null ? [unit.cell_id] : [])),
  );
  for (const epicID of epicIDs) {
    const consolidation = consolidationState?.epicID === epicID ? consolidationState : undefined;
    if (consolidation?.status === "completed") continue;
    let children: readonly EpicChildCell[];
    try {
      children = await listEpicChildCells(runtime, sessionID, epicID);
    } catch {
      continue;
    }
    // Self-healing: a consolidation cell already closed in the hive wins over
    // the persisted pointer (the coordinator may have closed it directly).
    const consolidationCell =
      consolidation === undefined
        ? undefined
        : children.find((cell) => cell.id === consolidation.cellID);
    if (consolidationCell !== undefined && isConsolidationCellFinished(consolidationCell.status)) {
      continue;
    }
    const workCells = children.filter(
      (cell) => cell.id !== epicID && cell.id !== consolidation?.cellID,
    );
    if (workCells.length <= 1) continue;
    const completed = workCells.filter(
      (cell) => doneCellIDs.has(cell.id) || isClosedDoneWorkCell(cell),
    );
    // Nothing landed: an unsuccessful mission may close without a consolidation.
    if (completed.length === 0) continue;
    const remaining = workCells.filter((cell) => !completed.includes(cell));
    const abandonAction = consolidation?.status === "ready"
      ? 'Repair the consolidation dispatch first (freeze its spec / fix its agent); abandon only if the mission is a no-go: '
      : "close the mission as unsuccessful: ";
    const action =
      remaining.length === 0
        ? `All ${workCells.length} work cells are complete; the only remaining action is to complete the epic consolidation` +
          `${consolidation === undefined ? "" : ` cell (${consolidation.cellID})`}; ${abandonAction}` +
          `swarm_finish({ abandon: true, reason_code: "blocked", reason: "<why the mission is a no-go>" })`
        : `Either complete the remaining cells (${remaining.map((cell) => cell.id).join(", ")}) ` +
          `and their consolidation, or ${abandonAction}` +
          `swarm_finish({ abandon: true, reason_code: "blocked", reason: "<why the mission is a no-go>" })`;
    throw new LocalToolError(
      "swarm_finish",
      "conflict",
      `consolidation required: epic ${epicID} has ${workCells.length} work cells ` +
        `(${completed.length} completed) and no completed consolidation ` +
        `(${consolidation === undefined ? "none prepared" : `status=${consolidation.status}`}). ${action}`,
    );
  }
}
export async function runFinish(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const reason = optionalStringInput("swarm_finish", input, "reason") ?? "";
  const abandon = input.abandon === true;
  requireWorkUnitRuntime("swarm_finish", runtime);
  return runNativeFinish(runtime, context, input, reason, abandon);
}

export function closeIntentForFinish(abandon: boolean, reasonCode?: string): "finish" | "cancel" | "abandon" {
  if (!abandon) return "finish";
  return reasonCode === "blocked" ? "abandon" : "cancel";
}
const reviewDecisionLocks = new Map<string, Promise<void>>();
const reviewLockContext = new AsyncLocalStorage<ReadonlySet<string>>();

export async function withReviewDecisionLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const held = reviewLockContext.getStore();
  if (held?.has(key) === true) {
    throw new Error(`reentrant review lock: ${key}`);
  }
  const nextHeld = new Set(held ?? []);
  nextHeld.add(key);
  return reviewLockContext.run(nextHeld, async () => {
    const previous = reviewDecisionLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    reviewDecisionLocks.set(key, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (reviewDecisionLocks.get(key) === current) reviewDecisionLocks.delete(key);
    }
  });
}

const NATIVE_TERMINAL_STATES: ReadonlySet<WorkUnit["state"]> = new Set([
  "DONE", "CHANGES_REQUESTED", "REJECTED", "CANCELLED", "ABANDONED", "REVOKED", "FAILED",
]);
const NATIVE_PENDING_COMPLETION_STATES: ReadonlySet<WorkUnit["state"]> = new Set([
  "SUBMITTED", "IN_REVIEW", "APPROVED", "PUBLISHING", "RETURNING",
]);
async function cleanupMissionWorktrees(
  runtime: SwarmxRuntime,
  projectRoot: string | undefined,
  cellIDs: Iterable<string>,
  sessionID: string,
): Promise<Array<{ readonly type: "warning"; readonly code: "worktree_cleanup_failed" | "worktree_cleanup_skipped"; readonly taskID: string; readonly message: string }>> {
  const warnings: Array<{ readonly type: "warning"; readonly code: "worktree_cleanup_failed" | "worktree_cleanup_skipped"; readonly taskID: string; readonly message: string }> = [];
  for (const cellID of cellIDs) {
    if (projectRoot === undefined) {
      warnings.push({ type: "warning", code: "worktree_cleanup_skipped", taskID: cellID, message: "canonical project root is not wired" });
      continue;
    }
    try {
      const result = parseBackendObject(
        await runToolForSession(runtime, "swarm_worktree_cleanup", { project_path: projectRoot, task_id: cellID }, sessionID, 120_000),
      );
      const nestedOutput = parseBackendObject(result.output);
      const failure = [result, nestedOutput].find(
        (candidate) =>
          candidate.success === false || candidate.ok === false || candidate.isError === true || typeof candidate.error === "string",
      );
      if (failure !== undefined) {
        throw new Error(typeof failure.error === "string" ? failure.error : "backend reported cleanup failure");
      }
    } catch (error) {
      warnings.push({
        type: "warning",
        code: "worktree_cleanup_failed",
        taskID: cellID,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return warnings;
}

async function runNativeFinish(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
  reason: string,
  abandon: boolean,
): Promise<ToolExecuteResult> {
  const tool = "swarm_finish";
  const targetSessionID = optionalStringInput(tool, input, "session_id");
  const reasonCode = optionalStringInput(tool, input, "reason_code");
  const sessionID = resolveSessionID(runtime, context);
  if (input.all_sessions === true || (targetSessionID !== undefined && targetSessionID !== sessionID)) {
    throw new LocalToolError(tool, "conflict", "native missions can only be closed by their owner session");
  }
  const scope = await requireWorkUnitMissionScope(tool, runtime, context);
  const lockKey = [scope.projectID, scope.sessionID].map(encodeURIComponent).join(":");
  return withReviewDecisionLock(lockKey, async () => {
    const units = await listUnits(scope.runtime.db, scope.mission.id);
    if (!abandon) {
      if (units.some((unit) => NATIVE_PENDING_COMPLETION_STATES.has(unit.state))) {
        throw new LocalToolError(tool, "conflict", "the mission has pending completion reviews");
      }
      if (units.some((unit) => !NATIVE_TERMINAL_STATES.has(unit.state))) {
        // RESERVED/BOUND attempts are drained by the close itself (grace window,
        // plan §3.2); every other live state still refuses the finish.
        const undrainable = units.filter(
          (unit) => !NATIVE_TERMINAL_STATES.has(unit.state) && unit.state !== "RESERVED" && unit.state !== "BOUND",
        );
        if (undrainable.length > 0) {
          throw new LocalToolError(tool, "conflict", "mission has unrevoked worker attempts");
        }
      }
      if (scope.mission.state === "OPEN") {
        await assertConsolidationComplete(
          runtime,
          scope.sessionID,
          parseNativeConsolidation(scope.mission.consolidation_json),
          units,
        );
      }
    }
    const actor = { kind: "coordinator" as const, sessionId: scope.sessionID };
    let mission: Mission;
    try {
      const intent = closeIntentForFinish(abandon, reasonCode);
      mission = intent === "finish"
        ? await scope.runtime.commands.finish(actor, {
            missionPk: scope.mission.id,
            ...(reason.length === 0 ? {} : { reason }),
          })
        : intent === "abandon"
          ? await scope.runtime.commands.abandon(actor, {
            missionPk: scope.mission.id,
            ...(reason.length === 0 ? {} : { reason }),
          })
          : await scope.runtime.commands.cancel(actor, {
            missionPk: scope.mission.id,
            ...(reason.length === 0 ? {} : { reason }),
          });
    } catch (error) {
      if (error instanceof MissionNotDrainedError) {
        throw new LocalToolError(tool, "conflict", "mission has unrevoked worker attempts");
      }
      throw nativeConflict(tool, error);
    }
    emitDecision(runtime.sessionEvents, {
      sessionID: scope.sessionID,
      epicID: scope.mission.epic_id ?? "",
      decisionType: abandon ? "mission_cancelled" : "mission_finished",
      payload: {
        project: scope.projectID,
        mission_id: mission.mission_id,
        mission_pk: mission.id,
        state: mission.state,
        outcome: mission.outcome,
        mode: mission.mode,
        reason,
        abandon,
      },
    });
    const cellIDs = new Set(units.flatMap((unit) => (unit.cell_id === null ? [] : [unit.cell_id])));
    const warnings = await cleanupMissionWorktrees(
      runtime,
      await resolveProjectRoot(tool, runtime),
      cellIDs,
      scope.sessionID,
    );
    return {
      output: {
        sessionID: scope.sessionID,
        finished: true,
        active: mission.state === "OPEN" || mission.state === "CLOSING",
        state: mission.state,
        outcome: mission.outcome,
        mode: mission.mode,
        reason,
        ...(warnings.length === 0 ? {} : { warnings }),
      },
      content: mission.state === "CLOSED_INCOMPLETE"
        ? `Mission ${scope.sessionID} closed incomplete (outcome=${String(mission.outcome)}, mode=${String(mission.mode)}).`
        : `Mission ${scope.sessionID} ${mission.state.toLowerCase()} (mode=${String(mission.mode)}).`,
    };
  });
}
