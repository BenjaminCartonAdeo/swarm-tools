import { hiveFor } from "../hive-access";
import { logSwallowed } from "../log";
import { asProjectPath } from "../project-path";
import {
  LocalToolError,
  type ConsolidationState,
  type SwarmxRuntime,
  type ToolExecuteContextLike,
  type ToolExecuteResult,
} from "../types";
import { derivedCellStatus } from "../workunit/derived-status";
import { listEffects } from "../workunit/effects";
import { listUnits } from "../workunit/mission";
import {
  dedupeNextActions,
  nextActionsForUnit,
  type NextAction,
} from "../workunit/next-actions";
import { projectMission } from "../workunit/projection";
import { readReviewFeedback } from "../workunit/review-feedback";
import type { Mission, WorkUnit } from "../workunit/schema";
import { listCellSpecs } from "../workunit/specs";
import { asArguments, nativeConflict, parseEpicCells, requireStringInput } from "./errors";
import type { EpicChildCell } from "./errors";
import {
  LIVE_UNIT_STATES,
  isLiveMission,
  latestCellUnit,
  listProjectNative,
  nativeEvidence,
  nativeOrphanCandidates,
  nativeWorkerUnit,
  requireAssignedWorkerScope,
  requireWorkUnitMissionScope,
  requireWorkUnitRuntime,
  resolveProjectID,
  resolveSessionID,
  runToolForSession,
  validateProjectFiles,
} from "./runtime";
import type { AssignedWorkerScope } from "./runtime";

interface MissionStatusCell {
  readonly cell_id: string;
  readonly derived_status: ReturnType<typeof derivedCellStatus>;
  readonly unit_state?: WorkUnit["state"];
  readonly effects: readonly { readonly kind: string; readonly state: string; readonly attempt: number }[];
  readonly blocked_by: readonly string[];
  readonly waived_dependencies?: readonly {
    readonly dependency_id: string;
    readonly reason: string;
    readonly at: number;
  }[];
  /** Reviewer feedback, normalised; `null` when the cell has no review. */
  readonly review_feedback: ReturnType<typeof readReviewFeedback>;
  readonly next_actions: readonly NextAction[];
}

/**
 * Builds the per-cell view of one mission: ledger units joined with the epic's
 * Hive cells, plus each cell's derived status and the mission-level actions.
 *
 * Hive is read in-process through {@link hiveFor}; dependency edges that are not
 * closed surface as `blocked_by`. Task 23 subtracts waived edges here.
 */
async function missionStatusCellView(
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  mission: Mission,
  projectID: string,
  sessionID: string,
  projectPath: string | undefined,
): Promise<{ cells: MissionStatusCell[]; nextActions: NextAction[] }> {
  const projected = await native.store.loadCells(projectID, sessionID);
  const units = await listUnits(native.db, mission.id);
  const cells = new Map<string, { id: string; title?: string; status?: string; attempts: number }>();
  for (const cell of projected) {
    cells.set(cell.id, {
      id: cell.id,
      ...(cell.title === undefined ? {} : { title: cell.title }),
      ...(cell.status === undefined ? {} : { status: cell.status }),
      attempts: cell.attempts,
    });
  }
  const path = projectPath === undefined ? undefined : asProjectPath(projectPath);
  const adapter = path === undefined ? undefined : hiveFor(native.db, path);
  // Hive dependency edges belong to the epic's children; a mission without an
  // epic has no Hive scope, so the ledger projection is the whole truth.
  const hiveScoped = adapter !== undefined && path !== undefined && mission.epic_id !== null;
  if (hiveScoped && adapter !== undefined && path !== undefined && mission.epic_id !== null) {
    const hiveCells = await adapter.queryCells(path, { parent_id: mission.epic_id, limit: 200 });
    for (const cell of hiveCells) {
      if (cell.id === mission.epic_id) continue;
      const existing = cells.get(cell.id);
      cells.set(cell.id, {
        id: cell.id,
        title: existing?.title ?? cell.title,
        status: existing?.status ?? cell.status,
        attempts: existing?.attempts ?? 0,
      });
    }
  }
  const views: MissionStatusCell[] = [];
  const ordered = [...cells.values()].sort((left, right) => left.id.localeCompare(right.id));
  const specs = await listCellSpecs(native.db, mission.id);
  const specByCell = new Map(specs.map((row) => [row.cellId, row]));
  const keyByCell = new Map(specs.map((row) => [row.cellId, row.specKey]));
  for (const cell of ordered) {
    const unit = latestCellUnit(units, cell.id);
    const effects = unit === undefined ? [] : await listEffects(native.db, unit.id);
    const blockedBy: string[] = [];
    if (hiveScoped && adapter !== undefined && path !== undefined) {
      const dependencies = await adapter.getDependencies(path, cell.id);
      for (const dependency of dependencies) {
        const target = await adapter.getCell(path, dependency.depends_on_id);
        if (target === null || target.status !== "closed") blockedBy.push(dependency.depends_on_id);
      }
    }
    const spec = specByCell.get(cell.id);
    const waivedKeys = new Set((spec?.waived ?? []).map((entry) => entry.dependencyId));
    const unmet = blockedBy.filter((dependencyCellId) => {
      const key = keyByCell.get(dependencyCellId);
      return key === undefined || !waivedKeys.has(key);
    });
    views.push({
      cell_id: cell.id,
      derived_status: derivedCellStatus({
        hiveStatus: unit === undefined ? (cell.status ?? null) : null,
        unit: unit ?? null,
        blockedBy: unmet,
      }),
      ...(unit === undefined ? {} : { unit_state: unit.state }),
      effects: effects.map((effect) => ({ kind: effect.kind, state: effect.state, attempt: effect.attempt })),
      blocked_by: unmet,
      ...(spec === undefined || spec.waived.length === 0
        ? {}
        : {
            waived_dependencies: spec.waived.map((entry) => ({
              dependency_id: entry.dependencyId,
              reason: entry.reason,
              at: entry.at,
            })),
          }),
      review_feedback: unit === undefined ? null : readReviewFeedback(unit),
      next_actions: unit === undefined ? [] : nextActionsForUnit(unit, effects),
    });
  }
  const nextActions: NextAction[] = [];
  if (views.length > 0 && views.every((view) => view.derived_status === "done")) {
    nextActions.push({ tool: "swarm_finish", why: "Every cell is done; close the mission." });
  } else {
    for (const view of views.filter((candidate) => candidate.derived_status === "needs_changes")) {
      const retry = view.next_actions.find((action) => action.tool === "swarm_spawn_retry");
      if (retry !== undefined) nextActions.push(retry);
    }
  }
  return { cells: views, nextActions: dedupeNextActions(nextActions) };
}

export async function runMissionStatus(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const native = requireWorkUnitRuntime("swarm_mission_status", runtime);
  const projectID = resolveProjectID(runtime);
  if (projectID === undefined) {
    throw new LocalToolError("swarm_mission_status", "runtime_unavailable", "project id is not wired");
  }
  return runNativeMissionStatus(runtime, native, projectID, context);
}

async function runNativeMissionStatus(
  runtime: SwarmxRuntime,
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  projectID: string,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const generations = await listProjectNative(native.db, projectID);
  // One row per session: its live generation, else its latest (list is newest first).
  const bySession = new Map<string, (typeof generations)[number]>();
  for (const entry of generations) {
    const current = bySession.get(entry.mission.session_id);
    if (current === undefined || (!isLiveMission(current.mission) && isLiveMission(entry.mission))) {
      bySession.set(entry.mission.session_id, entry);
    }
  }
  const sessionID = resolveSessionID(runtime, context);
  const current = sessionID === undefined ? undefined : bySession.get(sessionID);
  const currentView = current === undefined
    ? undefined
    : await missionStatusCellView(
        native,
        current.mission,
        projectID,
        current.mission.session_id,
        typeof runtime.projectPath === "string" ? runtime.projectPath : undefined,
      );
  const rows = [...bySession.values()].map((entry) => {
    const state = projectMission({ mission: entry.mission, units: entry.units, assignments: [] });
    return {
      sessionID: state.sessionID,
      active: state.active,
      mode: state.mode,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      counts: state.counts,
      attempts: entry.units.length,
      unrevokedAttempts: entry.units.filter(
        (unit) => unit.state !== "REVOKED" && (LIVE_UNIT_STATES.has(unit.state) || unit.state === "DONE"),
      ).length,
      pendingCompletions: entry.units
        .filter((unit) => (unit.state === "SUBMITTED" || unit.state === "IN_REVIEW") && unit.cell_id !== null)
        .map((unit) => unit.cell_id as string),
      // Only the current session's live mission carries the enriched view; other
      // sessions keep the shape older swarmx builds emit.
      ...(entry === current && currentView !== undefined
        ? {
            cells: currentView.cells,
            ...(currentView.nextActions.length === 0 ? {} : { next_actions: currentView.nextActions }),
          }
        : {}),
    };
  });
  const orphanCount = nativeOrphanCandidates(runtime, generations.flatMap((entry) => entry.units)).length;
  return {
    output: { projectID, missions: rows, orphanAttempts: orphanCount },
    content: rows
      .map(
        (row) =>
          `${row.active ? "ACTIVE" : "inactive"} ${row.sessionID} mode=${row.mode} spawns=${row.counts.spawns} unrevoked=${row.unrevokedAttempts} pending=${row.pendingCompletions.length}`,
      )
      .concat(`orphan attempts: ${orphanCount}`)
      .join("\n"),
  };
}
export async function runCancelCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  requireWorkUnitRuntime("swarm_cancel_completion", runtime);
  return runNativeCancelCompletion(runtime, context, input);
}

export async function runAmendCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const beadID = requireStringInput("swarm_amend_completion", input, "bead_id");
  const reason = requireStringInput("swarm_amend_completion", input, "reason");
  const scope = await requireAssignedWorkerScope(runtime, context, "swarm_amend_completion");
  requireWorkUnitRuntime("swarm_amend_completion", runtime);
  return runNativeAmendCompletion(runtime, context, input, scope, beadID, reason);
}

export async function runReset(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
): Promise<ToolExecuteResult> {
  const scope = await requireWorkUnitMissionScope("swarm_reset", runtime, context);
  await scope.runtime.commands.cancel(
    { kind: "coordinator", sessionId: scope.sessionID },
    { missionPk: scope.mission.id },
  );
  return {
    output: { sessionID: scope.sessionID, reset: true },
    content: `Mission ${scope.sessionID} reset. Call swarm_set_budget to start a new mission.`,
  };
}
/** One epic child as returned by `hive_cells` (read-only projection). */

/** Lists the children of one epic, in-process when a WorkUnit DB is wired. */
export async function listEpicChildCells(
  runtime: SwarmxRuntime,
  sessionID: string,
  epicID: string,
  projectRoot?: string,
): Promise<EpicChildCell[]> {
  const db = runtime.workUnit?.db;
  const root = projectRoot ?? runtime.projectPath;
  if (db !== undefined && root !== undefined) {
    const projectPath = asProjectPath(root);
    if (projectPath !== undefined) {
      try {
        const cells = await hiveFor(db, projectPath).queryCells(projectPath, { parent_id: epicID });
        return cells.map((cell) => ({
          id: cell.id,
          status: cell.status,
          ...(cell.title === undefined ? {} : { title: cell.title }),
          ...(cell.closed_reason == null ? {} : { closedReason: cell.closed_reason }),
        }));
      } catch (error) {
        // A database that never received the Hive schema (the unit-test rigs, or a
        // brand-new file) keeps the CLI path instead of failing the tool outright.
        logSwallowed("catalog.listEpicChildCells", error, { epicID });
      }
    }
  }
  // `parent_id` is a first-class filter of the backend `hive_cells` schema
  // (opencode-swarm-plugin/src/hive.ts: `parent_id` → adapter.queryCells), and
  // the local catalog spec declares it too, so the CLI forwards it verbatim.
  const output = await runToolForSession(
    runtime,
    "hive_cells",
    {
      ...(projectRoot === undefined && runtime.projectPath === undefined
        ? {}
        : { project_key: projectRoot ?? runtime.projectPath }),
      parent_id: epicID,
      limit: 200,
    },
    sessionID,
    60_000,
    projectRoot,
  );
  return parseEpicCells(output);
}
function amendableFiles(
  projectPath: string,
  requested: readonly string[],
): { effective: string[]; excluded: Array<{ file: string; reason: string }> } {
  const effective: string[] = [];
  const excluded: Array<{ file: string; reason: string }> = [];
  for (const file of requested) {
    const tracked = Bun.spawnSync(["git", "ls-files", "--error-unmatch", "--", file], {
      cwd: projectPath,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (tracked.exitCode !== 0) {
      excluded.push({ file, reason: "untracked" });
      continue;
    }
    const diff = Bun.spawnSync(["git", "diff", "HEAD", "--", file], {
      cwd: projectPath,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (diff.stdout.toString().trim().length === 0) {
      excluded.push({ file, reason: "no diff" });
      continue;
    }
    effective.push(file);
  }
  return { effective, excluded };
}

async function runNativeAmendCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
  worker: AssignedWorkerScope,
  beadID: string,
  reason: string,
): Promise<ToolExecuteResult> {
  const { unit, workUnit } = await nativeWorkerUnit(runtime, worker, "swarm_amend_completion");
  const evidence = nativeEvidence(unit);
  if (
    context.sessionID === undefined ||
    unit.cell_id !== beadID ||
    unit.state !== "SUBMITTED" ||
    unit.worker_session !== context.sessionID ||
    evidence === undefined
  ) {
    throw new LocalToolError("swarm_amend_completion", "conflict", "no amendable pending completion for this worker");
  }
  const validated = await validateProjectFiles(
    runtime,
    "swarm_amend_completion",
    { ...input, project_key: evidence.projectPath },
    evidence.projectPath,
  );
  const { effective, excluded } = amendableFiles(evidence.projectPath, validated.files_touched as string[]);
  try {
    await workUnit.commands.amendCompletion(
      { kind: "worker", sessionId: context.sessionID },
      { unitId: unit.id, filesTouched: effective, reason },
    );
  } catch (error) {
    throw nativeConflict("swarm_amend_completion", error);
  }
  return {
    output: { bead_id: beadID, files_touched: effective, excluded, reason },
    content: `Amended ${beadID}: effective files=${effective.length}, excluded=${excluded.length}`,
  };
}
export async function runReconcile(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  args: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const scope = await requireWorkUnitMissionScope("swarm_reconcile", runtime, context);
  const rawCell = args.cell_id;
  const cellId = typeof rawCell === "string" && rawCell.length > 0 ? rawCell : undefined;
  scope.runtime.createEffectPorts({
    runTool: (name, toolArgs) => runToolForSession(runtime, name, toolArgs, scope.sessionID, 120_000),
  } as Pick<SwarmxRuntime, "runTool">);
  let reports;
  try {
    reports = await scope.runtime.commands.reconcile(
      { kind: "coordinator", sessionId: scope.sessionID },
      { missionPk: scope.mission.id, ...(cellId === undefined ? {} : { cellId }) },
    );
  } catch (error) {
    throw nativeConflict("swarm_reconcile", error);
  }
  const units = reports.map((report) => ({
    unit_id: report.unitId,
    cell_id: report.cellId,
    state_before: report.stateBefore,
    state_after: report.stateAfter,
    effects: report.effects,
    outcome: report.outcome,
    next_actions: report.nextActions,
  }));
  return {
    output: { units },
    content: units.length === 0
      ? "No unit stuck in PUBLISHING or RETURNING."
      : units.map((unit) => `${unit.unit_id} (${unit.cell_id ?? "no cell"}): ${unit.state_before} -> ${unit.state_after} [${unit.outcome}]`).join("\n"),
  };
}
async function runNativeCancelCompletion(
  runtime: SwarmxRuntime,
  context: ToolExecuteContextLike,
  input: Record<string, unknown>,
): Promise<ToolExecuteResult> {
  const scope = await requireWorkUnitMissionScope("swarm_cancel_completion", runtime, context);
  const beadID = requireStringInput("swarm_cancel_completion", input, "bead_id");
  const reason = requireStringInput("swarm_cancel_completion", input, "reason");
  if (scope.mission.state !== "OPEN") {
    throw new LocalToolError("swarm_cancel_completion", "not_found", "no active mission");
  }
  const unit = latestCellUnit(await listUnits(scope.runtime.db, scope.mission.id), beadID);
  // Any pre-decision state can be withdrawn: waiting for a review, or a worker
  // attempt that never bound or never submitted. The command still fences it.
  const withdrawable = new Set(["SUBMITTED", "RESERVED", "BOUND", "IN_REVIEW"]);
  if (unit === undefined || !(withdrawable.has(unit.state) || (unit.state === "CANCELLED" && unit.reason === reason))) {
    throw new LocalToolError("swarm_cancel_completion", "not_found", "no pending completion for this cell in the active mission");
  }
  try {
    await scope.runtime.commands.cancelCompletion(
      { kind: "coordinator", sessionId: scope.sessionID },
      { unitId: unit.id, reason },
    );
  } catch (error) {
    throw nativeConflict("swarm_cancel_completion", error);
  }
  return {
    output: { bead_id: beadID, canceled: true, reason },
    content: `Pending completion for ${beadID} canceled: ${reason}`,
  };
}
export function parseNativeConsolidation(json: string | null): ConsolidationState | undefined {
  if (json === null) return undefined;
  try {
    const record = asArguments(JSON.parse(json));
    if (
      typeof record.epicID === "string" &&
      typeof record.cellID === "string" &&
      (record.status === "ready" || record.status === "completed") &&
      typeof record.createdAt === "number"
    ) {
      return record as unknown as ConsolidationState;
    }
  } catch {
    // Malformed consolidation is treated as absent. swarmx: intentional-swallow malformed stored state
  }
  return undefined;
}
