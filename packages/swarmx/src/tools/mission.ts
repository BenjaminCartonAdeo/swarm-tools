import { hiveFor } from "../hive-access";
import { logSwallowed } from "../log";
import { asProjectPath } from "../project-path";
import { emitDecision } from "../session-events";
import {
  LocalToolError,
  type ConsolidationState,
  type MissionCellSnapshot,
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

interface StatusCellEntry {
  readonly id: string;
  readonly title?: string;
  readonly status?: string;
  readonly attempts: number;
}

type CellSpecRow = Awaited<ReturnType<typeof listCellSpecs>>[number];

interface HiveScope {
  readonly adapter: ReturnType<typeof hiveFor>;
  readonly path: NonNullable<ReturnType<typeof asProjectPath>>;
  readonly epicId: string;
}

function resolveHiveScope(
  native: NonNullable<SwarmxRuntime["workUnit"]>,
  mission: Mission,
  projectPath: string | undefined,
): HiveScope | undefined {
  if (projectPath === undefined || mission.epic_id === null) return undefined;
  const path = asProjectPath(projectPath);
  if (path === undefined) return undefined;
  return { adapter: hiveFor(native.db, path), path, epicId: mission.epic_id };
}

function buildProjectedCellMap(projected: readonly MissionCellSnapshot[]): Map<string, StatusCellEntry> {
  const cells = new Map<string, StatusCellEntry>();
  for (const cell of projected) {
    cells.set(cell.id, {
      id: cell.id,
      ...(cell.title === undefined ? {} : { title: cell.title }),
      ...(cell.status === undefined ? {} : { status: cell.status }),
      attempts: cell.attempts,
    });
  }
  return cells;
}

function mergeHiveCells(
  cells: Map<string, StatusCellEntry>,
  hiveCells: readonly { readonly id: string; readonly title: string; readonly status: string }[],
  epicId: string,
): void {
  for (const cell of hiveCells) {
    if (cell.id === epicId) continue;
    const existing = cells.get(cell.id);
    cells.set(cell.id, {
      id: cell.id,
      title: existing?.title ?? cell.title,
      status: existing?.status ?? cell.status,
      attempts: existing?.attempts ?? 0,
    });
  }
}

async function collectBlockedBy(
  scope: HiveScope | undefined,
  cellId: string,
): Promise<string[]> {
  if (scope === undefined) return [];
  const dependencies = await scope.adapter.getDependencies(scope.path, cellId);
  const blockedBy: string[] = [];
  for (const dependency of dependencies) {
    const target = await scope.adapter.getCell(scope.path, dependency.depends_on_id);
    if (target === null || target.status !== "closed") blockedBy.push(dependency.depends_on_id);
  }
  return blockedBy;
}

async function unmetDependencies(
  scope: HiveScope | undefined,
  cellId: string,
  spec: CellSpecRow | undefined,
  specKeys: ReadonlyMap<string, string>,
): Promise<string[]> {
  const blockedBy = await collectBlockedBy(scope, cellId);
  const waivedKeys = new Set((spec?.waived ?? []).map((entry) => entry.dependencyId));
  return blockedBy.filter((dependencyCellId) => {
    const key = specKeys.get(dependencyCellId);
    return key === undefined || !waivedKeys.has(key);
  });
}

function waivedDependenciesField(
  spec: CellSpecRow | undefined,
): { waived_dependencies?: MissionStatusCell["waived_dependencies"] } {
  if (spec === undefined || spec.waived.length === 0) return {};
  return {
    waived_dependencies: spec.waived.map((entry) => ({
      dependency_id: entry.dependencyId,
      reason: entry.reason,
      at: entry.at,
    })),
  };
}

interface BuildStatusCellInput {
  readonly cell: StatusCellEntry;
  readonly unit: WorkUnit | undefined;
  readonly db: NonNullable<SwarmxRuntime["workUnit"]>["db"];
  readonly scope: HiveScope | undefined;
  readonly spec: CellSpecRow | undefined;
  readonly specKeys: ReadonlyMap<string, string>;
}

async function buildMissionStatusCell(input: BuildStatusCellInput): Promise<MissionStatusCell> {
  const { cell, unit, db, scope, spec, specKeys } = input;
  const effects = unit === undefined ? [] : await listEffects(db, unit.id);
  const unmet = await unmetDependencies(scope, cell.id, spec, specKeys);
  return {
    cell_id: cell.id,
    derived_status: derivedCellStatus({
      hiveStatus: unit === undefined ? (cell.status ?? null) : null,
      unit: unit ?? null,
      blockedBy: unmet,
    }),
    ...(unit === undefined ? {} : { unit_state: unit.state }),
    effects: effects.map((effect) => ({ kind: effect.kind, state: effect.state, attempt: effect.attempt })),
    blocked_by: unmet,
    ...waivedDependenciesField(spec),
    review_feedback: unit === undefined ? null : readReviewFeedback(unit),
    next_actions: unit === undefined ? [] : nextActionsForUnit(unit, effects),
  };
}

function buildMissionNextActions(views: readonly MissionStatusCell[]): NextAction[] {
  const nextActions: NextAction[] = [];
  const allDone = views.length > 0 && views.every((view) => view.derived_status === "done");
  if (allDone) {
    nextActions.push({ tool: "swarm_finish", why: "Every cell is done; close the mission." });
  } else {
    for (const view of views) {
      if (view.derived_status !== "needs_changes") continue;
      const retry = view.next_actions.find((action) => action.tool === "swarm_spawn_retry");
      if (retry !== undefined) nextActions.push(retry);
    }
  }
  return dedupeNextActions(nextActions);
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
  const cells = buildProjectedCellMap(projected);
  const scope = resolveHiveScope(native, mission, projectPath);
  // Hive dependency edges belong to the epic's children; a mission without an
  // epic has no Hive scope, so the ledger projection is the whole truth.
  if (scope !== undefined) {
    const hiveCells = await scope.adapter.queryCells(scope.path, { parent_id: scope.epicId, limit: 200 });
    mergeHiveCells(cells, hiveCells, scope.epicId);
  }
  const specs = await listCellSpecs(native.db, mission.id);
  const specByCell = new Map(specs.map((row) => [row.cellId, row]));
  const keyByCell = new Map(specs.map((row) => [row.cellId, row.specKey]));
  const ordered = [...cells.values()].sort((left, right) => left.id.localeCompare(right.id));
  const views: MissionStatusCell[] = [];
  for (const cell of ordered) {
    views.push(
      await buildMissionStatusCell({
        cell,
        unit: latestCellUnit(units, cell.id),
        db: native.db,
        scope,
        spec: specByCell.get(cell.id),
        specKeys: keyByCell,
      }),
    );
  }
  return { cells: views, nextActions: buildMissionNextActions(views) };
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
    const consolidation = parseNativeConsolidation(entry.mission.consolidation_json);
    let cancelReason: string | undefined;
    try {
      const meta = typeof entry.mission.meta_json === "string"
        ? JSON.parse(entry.mission.meta_json) as { cancel?: { reason?: unknown } }
        : null;
      if (typeof meta?.cancel?.reason === "string") cancelReason = meta.cancel.reason;
    } catch {
      // swarmx: intentional-swallow malformed stored metadata must not throw from the status row map
    }
    return {
      sessionID: state.sessionID,
      active: state.active,
      mode: state.mode,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      counts: state.counts,
      state: entry.mission.state,
      outcome: entry.mission.outcome ?? null,
      closeIntent: entry.mission.close_intent ?? null,
      ...(cancelReason === undefined ? {} : { reason: cancelReason.slice(0, 500) }),
      ...(consolidation === undefined ? {} : { consolidation: { status: consolidation.status, cell_id: consolidation.cellID } }),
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
  const mission = await scope.runtime.commands.cancel(
    { kind: "coordinator", sessionId: scope.sessionID },
    { missionPk: scope.mission.id },
  );
  emitDecision(runtime.sessionEvents, {
    sessionID: scope.sessionID,
    epicID: mission.epic_id ?? "",
    decisionType: "mission_cancelled",
    payload: {
      project: scope.projectID,
      mission_id: mission.mission_id,
      mission_pk: mission.id,
      state: mission.state,
      reason: "reset",
      reset: true,
    },
  });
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
  // Repair rewrites the projection: only an explicit mode=repair may do it.
  const mode = args.mode === "repair" ? "repair" : "report";
  scope.runtime.createEffectPorts({
    runTool: (name, toolArgs) => runToolForSession(runtime, name, toolArgs, scope.sessionID, 120_000),
  } as Pick<SwarmxRuntime, "runTool">);
  let report;
  try {
    report = await scope.runtime.commands.reconcileMission(
      { kind: "coordinator", sessionId: scope.sessionID },
      { missionPk: scope.mission.id, mode, ...(cellId === undefined ? {} : { cellId }) },
    );
  } catch (error) {
    throw nativeConflict("swarm_reconcile", error);
  }
  const units = report.units.map((unit) => ({
    unit_id: unit.unitId,
    cell_id: unit.cellId,
    state_before: unit.stateBefore,
    state_after: unit.stateAfter,
    effects: unit.effects,
    outcome: unit.outcome,
    next_actions: unit.nextActions,
  }));
  const leases = report.leases.map((lease) => ({
    unit_id: lease.unitId,
    cell_id: lease.cellId,
    state_before: lease.stateBefore,
    fence: lease.fence,
  }));
  const mission = {
    mission_id: report.mission.missionId,
    state_before: report.mission.stateBefore,
    state_after: report.mission.stateAfter,
    replayed: report.mission.replayed,
    blocked: report.mission.blocked,
    ...(report.mission.reason === undefined ? {} : { reason: report.mission.reason }),
  };
  const projection = {
    mode: report.projection.mode,
    repaired: report.projection.repaired,
    drift: report.projection.drift,
  };
  const lines = [
    ...units.map((unit) => `${unit.unit_id} (${unit.cell_id ?? "no cell"}): ${unit.state_before} -> ${unit.state_after} [${unit.outcome}]`),
    ...leases.map((lease) => `lease expired: ${lease.unit_id} (${lease.cell_id ?? "no cell"}) ${lease.state_before} -> FAILED @fence ${lease.fence}`),
    `mission ${mission.mission_id}: ${mission.state_before} -> ${mission.state_after}${mission.blocked ? ` [blocked: ${mission.reason ?? "unknown"}]` : ""}`,
    `projection (${projection.mode}): ${projection.drift.length} drift(s)${projection.repaired ? ", repaired" : ""}`,
  ];
  return { output: { units, leases, mission, projection }, content: lines.join("\n") };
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
